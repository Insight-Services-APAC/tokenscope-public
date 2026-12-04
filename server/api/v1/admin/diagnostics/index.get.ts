import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { previewSwitches, visibleWorkerSql } from '../../../../db/preview-features'
import { requestClock } from '../../../../utils/request-clock'
import { hiddenWorkerNames } from '../../../../workers/registry'
import {
  classifyDispatchDuration,
  dispatchBudgetReason as dispatchBudgetReasonFor,
  DISPATCH_TIMEOUT_MS,
  type DispatchBudgetState,
} from '#shared/workers/dispatch-budget'
import {
  classifyProbeError,
  readUnavailable,
  type ReadAvailability,
} from '../../../../utils/redact-probe-error'

interface MigrationRow extends Record<string, unknown> {
  name: string
  applied_at: string
}

interface LastSyncRow extends Record<string, unknown> {
  source: string
  ts: string | null
}

const STALE_AFTER_MINUTES = 360

export default defineEventHandler(async (event) => {
  const session = await requireRole(event, 'admin')

  let lastSyncRead: ReadAvailability = { available: true }
  let directoryReadRead: ReadAvailability = { available: true }
  let directoryRead: { readAt: string | null; now: string } | null = null
  let pipelineRead: ReadAvailability = { available: true }
  let workersRead: ReadAvailability = { available: true }

  const requestNow = requestClock(event).now
  const pgStart = Date.now()
  let pgReachable = false
  let pgError: string | null = null
  let pgErrorCorrelationId: string | null = null
  let activeMigration: string | null = null
  let pgLatencyMs = 0
  // why(perf): the four reads are independent, so they run together and the page waits for the slowest, not the sum
  const readPostgres = async (): Promise<void> => {
  try {
    await withRequestRls(event, async (tx) => {
      await tx.execute(sql`SELECT 1`)
      pgReachable = true
      try {
        const migRows = await tx.execute<MigrationRow>(sql`
          SELECT name, COALESCE(applied_at::text, '') AS applied_at
          FROM _drizzle_migrations
          ORDER BY applied_at DESC NULLS LAST
          LIMIT 1
        `)
        const row = [...migRows][0]
        if (row) activeMigration = row.name
      } catch (migErr) {
        const message = migErr instanceof Error ? migErr.message : String(migErr)
        if (/_drizzle_migrations/.test(message)) {
          activeMigration = 'unknown (migration marker table absent)'
        } else {
          throw migErr
        }
      }
    })
  } catch (err) {
    const classified = classifyProbeError(err, 'diagnostics:postgres')
    pgError = classified.reason
    pgErrorCorrelationId = classified.correlationId
  }
  pgLatencyMs = Date.now() - pgStart
  }

  const redis = { unavailable: true as const, reason: 'redis not wired in MVP-Final' }

  const queues = { unavailable: true as const, reason: 'bullmq not wired in MVP-Final' }

  const readDirectoryRead = async (): Promise<void> => {
    try {
      const rows = await withRequestRls(event, (tx) =>
        tx.execute<{ read_at: string | null }>(sql`
          SELECT to_char(read_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS read_at FROM directory_roster_read LIMIT 1`),
      )
      directoryRead = { readAt: [...rows][0]?.read_at ?? null, now: requestNow }
    } catch (err) {
      directoryReadRead = readUnavailable(err, 'diagnostics:directory-read')
    }
  }

  let lastSync: { source: string; ts: string | null }[] = []
  const readLastSync = async (): Promise<void> => {
  try {
    const rows = await withRequestRls(event, (tx) =>
      tx.execute<LastSyncRow>(sql`
        SELECT source, MAX(last_sync_at)::text AS ts
        FROM (
          SELECT source, last_sync_at FROM teammate WHERE last_sync_at IS NOT NULL
          UNION ALL
          SELECT source, last_sync_at FROM org_unit WHERE last_sync_at IS NOT NULL
        ) s
        GROUP BY source
        ORDER BY source
      `),
    )
    lastSync = [...rows].map((r) => ({ source: r.source, ts: r.ts }))
  } catch (err) {
    lastSyncRead = readUnavailable(err, 'diagnostics:last-sync')
  }
  }

  const regionFilter =
    session.role === 'admin'
      ? sql`WHERE teammate_id IN (SELECT id FROM teammate WHERE region_id = ${session.regionId}::uuid)`
      : sql``
  let pipeline: {
    lastUsageSeen: string | null
    lastLedgerWrite: string | null
    usageAgeMinutes: number | null
    ledgerAgeMinutes: number | null
    status: 'ok' | 'warn' | 'stale' | 'unknown'
  } = { lastUsageSeen: null, lastLedgerWrite: null, usageAgeMinutes: null, ledgerAgeMinutes: null, status: 'unknown' }
  const readPipeline = async (): Promise<void> => {
  try {
    const rows = await withRequestRls(event, (tx) =>
      tx.execute<{ last_usage: string | null; last_write: string | null }>(sql`
        SELECT MAX(ts_event)::text AS last_usage, MAX(ts_recorded)::text AS last_write
        FROM attribution_record ${regionFilter}
      `),
    )
    const r = [...rows][0]
    const now = Date.parse(requestNow)
    const ageMin = (ts: string | null): number | null =>
      ts ? Math.max(0, Math.round((now - new Date(ts).getTime()) / 60000)) : null
    const usageAge = ageMin(r?.last_usage ?? null)
    const ledgerAge = ageMin(r?.last_write ?? null)
    const status: 'ok' | 'warn' | 'stale' | 'unknown' =
      usageAge == null ? 'unknown' : usageAge < 60 ? 'ok' : usageAge < STALE_AFTER_MINUTES ? 'warn' : 'stale'
    pipeline = {
      lastUsageSeen: r?.last_usage ?? null,
      lastLedgerWrite: r?.last_write ?? null,
      usageAgeMinutes: usageAge,
      ledgerAgeMinutes: ledgerAge,
      status,
    }
  } catch (err) {
    pipelineRead = readUnavailable(err, 'diagnostics:pipeline')
  }
  }

  let workers: {
    worker: string
    status: string
    finishedAt: string | null
    startedAt: string | null
    durationMs: number | null
    ageMinutes: number | null
    startedAgeMinutes: number | null
    consecutiveFailures: number
    rag: 'ok' | 'failing' | 'stale' | 'disabled' | 'unknown'
    dispatchBudget: DispatchBudgetState | null
    dispatchBudgetReason: string | null
  }[] = []
  const STALE_RUNNING_MINUTES = 15
  const readWorkers = async (): Promise<void> => {
  try {
    const rows = await withRequestRls(event, async (tx) => {
      const visible = visibleWorkerSql(sql`worker_name`, hiddenWorkerNames(await previewSwitches(tx)))
      return tx.execute<{
        worker_name: string
        status: string
        finished_at: string | null
        started_at: string
        duration_ms: number | null
        rows_affected: number | null
        sessions_processed: string | null
        new_events_seen: string | null
        source_coverage: string | null
        source_rows_received: string | null
        source_rows_dropped: string | null
        consecutive_failures: number
      }>(sql`
        WITH names AS (
          SELECT DISTINCT worker_name FROM worker_run WHERE ${visible}
        )
        SELECT r.worker_name,
               r.status,
               r.finished_at::text AS finished_at,
               r.started_at::text AS started_at,
               r.duration_ms,
               r.rows_affected,
               (r.result->>'sessionsProcessed') AS sessions_processed,
               (r.result->>'newEventsSeen') AS new_events_seen,
               (r.result->'sourceCoverage'->>'status') AS source_coverage,
               (r.result->'sourceCoverage'->>'rowsReceived') AS source_rows_received,
               (r.result->'sourceCoverage'->>'rowsDropped') AS source_rows_dropped,
               f.consecutive_failures::int AS consecutive_failures
        FROM names n
        CROSS JOIN LATERAL (
          SELECT w.worker_name, w.status, w.finished_at, w.started_at, w.duration_ms, w.rows_affected, w.result
          FROM worker_run w
          WHERE w.worker_name = n.worker_name
          ORDER BY w.started_at DESC, w.id DESC
          LIMIT 1
        ) r
        CROSS JOIN LATERAL (
          SELECT COUNT(*) AS consecutive_failures
          FROM worker_run w
          WHERE w.worker_name = n.worker_name
            AND w.status = 'failure'
            AND NOT EXISTS (
              SELECT 1 FROM worker_run o
              WHERE o.worker_name = n.worker_name AND o.status IN ('success', 'skipped')
                AND (o.started_at, o.id) > (w.started_at, w.id))
        ) f
        ORDER BY r.worker_name
      `)
    })
    const now = Date.parse(requestNow)
    const ageMin = (ts: string | null): number | null =>
      ts ? Math.max(0, Math.round((now - new Date(ts).getTime()) / 60000)) : null
    workers = [...rows].map((r) => {
      const consecutiveFailures = Number(r.consecutive_failures) || 0
      const startedAgeMinutes = ageMin(r.started_at ?? null)
      let rag: 'ok' | 'failing' | 'stale' | 'disabled' | 'unknown'
      if (consecutiveFailures >= 1) rag = 'failing'
      else if (r.status === 'success') rag = 'ok'
      else if (r.status === 'skipped') rag = 'disabled'
      else if (r.status === 'running') {
        rag =
          startedAgeMinutes != null && startedAgeMinutes >= STALE_RUNNING_MINUTES
            ? 'failing'
            : 'ok'
      } else rag = 'unknown'
      const rawDuration = r.duration_ms == null ? null : Number(r.duration_ms)
      const durationMs = rawDuration != null && Number.isFinite(rawDuration) ? rawDuration : null
      const dispatchBudget = classifyDispatchDuration(durationMs)
      return {
        worker: r.worker_name,
        status: r.status,
        finishedAt: r.finished_at,
        startedAt: r.started_at ?? null,
        durationMs,
        ageMinutes: ageMin(r.finished_at ?? r.started_at),
        startedAgeMinutes,
        consecutiveFailures,
        rowsAffected: r.rows_affected == null ? null : Number(r.rows_affected),
        sessionsProcessed: r.sessions_processed == null ? null : Number(r.sessions_processed),
        newEventsSeen: r.new_events_seen == null ? null : Number(r.new_events_seen),
        sourceCoverage: r.source_coverage,
        sourceRowsReceived: r.source_rows_received == null ? null : Number(r.source_rows_received),
        sourceRowsDropped: r.source_rows_dropped == null ? null : Number(r.source_rows_dropped),
        rag,
        dispatchBudget,
        dispatchBudgetReason: dispatchBudgetReasonFor(dispatchBudget, durationMs),
      }
    })
  } catch (err) {
    workersRead = readUnavailable(err, 'diagnostics:workers')
  }
  }

  await Promise.all([readPostgres(), readLastSync(), readDirectoryRead(), readPipeline(), readWorkers()])

  return {
    postgres: {
      reachable: pgReachable,
      latencyMs: pgLatencyMs,
      activeMigration,
      ...(pgError ? { error: pgError, errorCorrelationId: pgErrorCorrelationId } : {}),
    },
    redis,
    queues,
    pipeline,
    workers,
    dispatchBudgetMs: DISPATCH_TIMEOUT_MS,
    lastSync,
    directoryRead,
    reads: { lastSync: lastSyncRead, directoryRead: directoryReadRead, pipeline: pipelineRead, workers: workersRead },
    nodeEnv: process.env.NODE_ENV ?? 'development',
    containerInfo: {
      revision: process.env.CONTAINER_APP_REVISION ?? null,
    },
  }
})
