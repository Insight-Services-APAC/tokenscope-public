import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../drizzle/schema'
import { runReadJoiner, selectJoinableInstances } from './azure-monitor-reader'
import { getTelemetryReader, type EventWindow, type TelemetryReader } from '../azure/reader'
import { consola } from 'consola'
import { describeError } from '../utils/redact-probe-error'

type Db = PostgresJsDatabase<typeof schema>

export const RECOVERY_BUDGET_MS = 90_000
export const SCHEDULED_LOOKBACK_DAYS = 7
export const SCHEDULED_INTERVAL_HOURS = 24
export const STARVE_MINUTES = 30

const DAY_MS = 24 * 60 * 60 * 1000

export type RecoveryKind = 'operator' | 'scheduled'

export interface TelemetryRecoveryResult {
  claimed: number
  requestId: string | null
  kind: RecoveryKind | null
  status: 'succeeded' | 'failed' | 'running' | null
  instancesProcessed: number
  daysProcessed: number
  rowsWritten: number
  errors: number
  scheduledQueued: string | null
  heapUsedPeakMb: number | null
  lookbackDaysApplied: number | null
}

interface ClaimedRecovery extends Record<string, unknown> {
  id: string
  kind: RecoveryKind
  instance_ids: string[]
  lookback_days: number
  cursor_index: number
  cursor_day: number
  requested_at_ms: string
}

export function dayWindow(requestedAt: Date, lookbackDays: number, day: number): EventWindow {
  const from = new Date(requestedAt.getTime() - (lookbackDays - day) * DAY_MS)
  return { from, to: new Date(from.getTime() + DAY_MS) }
}

export async function enqueueScheduledPass(db: Db): Promise<string | null> {
  await db.execute(sql`
    UPDATE telemetry_recovery_request
       SET status = 'failed', finished_at = now(),
           error = COALESCE(error || ' — ', '') || 'superseded by the next daily pass'
     WHERE kind = 'scheduled'
       AND status IN ('pending', 'running')
       AND requested_at <= now() - (${SCHEDULED_INTERVAL_HOURS} * INTERVAL '1 hour')
  `)
  const recent = await db.execute<{ one: number }>(sql`
    SELECT 1 AS one FROM telemetry_recovery_request
     WHERE kind = 'scheduled'
       AND (status IN ('pending', 'running')
            OR requested_at > now() - (${SCHEDULED_INTERVAL_HOURS} * INTERVAL '1 hour'))
     LIMIT 1
  `)
  if (recent.length > 0) return null
  const { ids } = await selectJoinableInstances(db)
  if (ids.length === 0) return null
  const rows = await db.execute<{ id: string }>(sql`
    INSERT INTO telemetry_recovery_request (kind, instance_ids, lookback_days, reason)
    VALUES ('scheduled',
            ${`{${ids.join(',')}}`}::uuid[],
            ${SCHEDULED_LOOKBACK_DAYS},
            'daily pass: re-read the last 7 days to recover late telemetry')
    ON CONFLICT DO NOTHING
    RETURNING id::text AS id
  `)
  return rows[0]?.id ?? null
}

export async function runTelemetryRecovery(
  db: Db,
  opts?: {
    now?: Date
    runId?: string | null
    budgetMs?: number
    readerFor?: (lookbackDays: number) => TelemetryReader
    scheduled?: boolean
  },
): Promise<TelemetryRecoveryResult> {
  const now = opts?.now ?? new Date()
  const runId = opts?.runId ?? null
  const budgetMs = opts?.budgetMs ?? RECOVERY_BUDGET_MS
  const readerFor = opts?.readerFor ?? ((lookbackDays: number) => getTelemetryReader({ lookbackDays }))

  let scheduledQueued: string | null = null
  try {
    if (opts?.scheduled ?? true) scheduledQueued = await enqueueScheduledPass(db)
  } catch (err) {
    consola.warn(`[telemetry-recovery] could not queue the daily pass: ${describeError(err)}`)
  }

  const claimedRows = await db.execute<ClaimedRecovery>(sql`
    UPDATE telemetry_recovery_request
       SET status = 'running',
           claimed_at = now(),
           started_at = COALESCE(started_at, now()),
           run_id = ${runId},
           error = NULL
     WHERE id = (
       SELECT id FROM telemetry_recovery_request
        WHERE status IN ('pending', 'running')
        ORDER BY (kind = 'scheduled'
                  AND COALESCE(claimed_at, requested_at) < now() - (${STARVE_MINUTES} * INTERVAL '1 minute')) DESC,
                 (kind = 'operator') DESC,
                 (status = 'running') DESC,
                 requested_at
          FOR UPDATE SKIP LOCKED
        LIMIT 1
     )
    RETURNING id::text AS id,
              kind,
              instance_ids::text[] AS instance_ids,
              lookback_days,
              cursor_index,
              cursor_day,
              floor(EXTRACT(EPOCH FROM requested_at) * 1000)::bigint::text AS requested_at_ms
  `)
  const req = claimedRows[0]
  const empty = {
    instancesProcessed: 0,
    daysProcessed: 0,
    rowsWritten: 0,
    errors: 0,
    scheduledQueued,
    heapUsedPeakMb: null,
    lookbackDaysApplied: null,
  }
  if (!req) return { claimed: 0, requestId: null, kind: null, status: null, ...empty }

  const ids = [...req.instance_ids]
  const lookback = req.lookback_days
  const requestedAt = new Date(Number(req.requested_at_ms))
  let cursor = Math.max(0, Math.min(Number(req.cursor_index) || 0, ids.length))
  let day = Math.max(0, Math.min(Number(req.cursor_day) || 0, lookback))
  let instancesThisRun = 0
  let daysThisRun = 0
  let rowsThisRun = 0
  let errorsThisRun = 0
  let heapPeak = 0
  let lookbackDaysApplied: number | null = null
  const result = (status: 'succeeded' | 'failed' | 'running'): TelemetryRecoveryResult => ({
    claimed: 1,
    requestId: req.id,
    kind: req.kind,
    status,
    instancesProcessed: instancesThisRun,
    daysProcessed: daysThisRun,
    rowsWritten: rowsThisRun,
    errors: errorsThisRun,
    scheduledQueued,
    heapUsedPeakMb: daysThisRun > 0 ? Math.round(heapPeak / (1024 * 1024)) : null,
    lookbackDaysApplied,
  })

  try {
    const deadline = Date.now() + budgetMs
    const reader = readerFor(lookback)
    while (cursor < ids.length) {
      const joined = await runReadJoiner(db, reader, {
        sessionIds: [ids[cursor]!],
        deepRescan: true,
        scoped: true,
        now,
        window: dayWindow(requestedAt, lookback, day),
      })
      lookbackDaysApplied = joined.lookbackDaysApplied ?? lookbackDaysApplied
      const dayErrors = joined.errors + joined.signalErrors
      rowsThisRun += joined.attributionRowsWritten
      errorsThisRun += dayErrors
      daysThisRun += 1
      heapPeak = Math.max(heapPeak, process.memoryUsage().heapUsed)
      day += 1
      if (day >= lookback) {
        day = 0
        cursor += 1
        instancesThisRun += 1
      }

      await db.execute(sql`
        UPDATE telemetry_recovery_request
           SET cursor_index = ${cursor},
               cursor_day = ${day},
               instances_processed = ${cursor},
               rows_written = rows_written + ${joined.attributionRowsWritten},
               errors = errors + ${dayErrors},
               claimed_at = now()
         WHERE id = ${req.id}::uuid
      `)
      if (Date.now() >= deadline) break
    }

    if (cursor >= ids.length) {
      await db.execute(sql`
        UPDATE telemetry_recovery_request
           SET status = 'succeeded', finished_at = now()
         WHERE id = ${req.id}::uuid
      `)
      return result('succeeded')
    }
    return result('running')
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (req.kind === 'scheduled') {
      await db.execute(sql`
        UPDATE telemetry_recovery_request SET error = ${message.slice(0, 2000)}, claimed_at = now()
         WHERE id = ${req.id}::uuid
      `)
      consola.warn(`[telemetry-recovery] scheduled pass ${req.id} hit an error and will resume: ${message}`)
      return result('running')
    }
    await db.execute(sql`
      UPDATE telemetry_recovery_request
         SET status = 'failed', finished_at = now(), error = ${message.slice(0, 2000)}
       WHERE id = ${req.id}::uuid
    `)
    consola.warn(`[telemetry-recovery] request ${req.id} failed: ${message}`)
    return result('failed')
  }
}
