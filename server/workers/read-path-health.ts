import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../drizzle/schema'
import { reportCondition, clearCondition } from '../alerts'
import { SOURCE_COVERAGE_WINDOW_MINUTES, type SourceCoverageStatus } from '../azure/dcr-metrics'

const READER_WORKER = 'azure-monitor-read'

const STALL_MIN_ZERO_RUNS = 3

const FLEET_EMITTING_FRESH_MS = 2 * 60 * 60 * 1000

const NO_SUCCESS_WINDOW_MS = 30 * 60 * 1000

const ALL_FAULT_MIN_SESSIONS = 2

export interface ReaderRun {
  status: string
  startedAtMs: number
  finishedAtMs?: number | null
  rowsAffected: number | null
  sessionsProcessed: number | null
  devicesAttempted?: number | null
  errors: number | null
  sourceCoverage: SourceCoverageStatus | null
  usageNewestMs?: number | null
  newEventsSeen: number | null
}

export function zeroWriteStreak<T extends { rowsAffected: number | null }>(runs: readonly T[]): T[] {
  let end = 0
  while (end < runs.length && runs[end]!.rowsAffected === 0) end += 1
  return runs.slice(0, end)
}

export function streakSourceCoverage(
  streak: ReadonlyArray<{
    startedAtMs: number
    sourceCoverage: SourceCoverageStatus | null
    usageNewestMs?: number | null
  }>,
  lastLandingMs: number | null = null,
  lastLandingFinishedMs: number | null = null,
): SourceCoverageStatus {
  const windowMs = SOURCE_COVERAGE_WINDOW_MINUTES * 60_000
  const oldestMs = streak.length > 0 ? streak[streak.length - 1]!.startedAtMs : null
  const withinWindowAfter = (r: { startedAtMs: number }, fromMs: number) =>
    r.startedAtMs >= fromMs && r.startedAtMs - fromMs <= windowMs
  const explained = (r: { startedAtMs: number; usageNewestMs?: number | null }) => {
    if (lastLandingMs === null) return oldestMs !== null && withinWindowAfter(r, oldestMs)
    if (!withinWindowAfter(r, lastLandingMs)) return false
    const usageAfterLanding =
      lastLandingFinishedMs !== null && r.usageNewestMs != null && r.usageNewestMs > lastLandingFinishedMs
    return !usageAfterLanding
  }
  if (streak.some((r) => r.sourceCoverage === 'rows-arrived' && !explained(r))) return 'rows-arrived'
  if (
    streak.some(
      (r) =>
        r.sourceCoverage === 'no-rows' || r.sourceCoverage === 'no-usage-waiting' || r.sourceCoverage === 'rows-arrived',
    )
  ) {
    return 'no-rows'
  }
  return 'unknown'
}

export function lastLandingBeforeStreak<T extends { startedAtMs: number; rowsAffected: number | null }>(
  runs: readonly T[],
  streak: readonly T[],
): number | null {
  const landing = runs.slice(streak.length).find((r) => r.rowsAffected !== null && r.rowsAffected > 0)
  return landing?.startedAtMs ?? null
}

export function lastLandingFinishBeforeStreak<
  T extends { startedAtMs: number; finishedAtMs?: number | null; rowsAffected: number | null },
>(runs: readonly T[], streak: readonly T[]): number | null {
  const landing = runs.slice(streak.length).find((r) => r.rowsAffected !== null && r.rowsAffected > 0)
  return landing?.finishedAtMs ?? null
}

export function hasWorkEvidenceCoverage(
  streak: ReadonlyArray<{
    startedAtMs: number
    sourceCoverage: SourceCoverageStatus | null
    usageNewestMs?: number | null
  }>,
  lastLandingMs: number | null = null,
  lastLandingFinishedMs: number | null = null,
): boolean {
  return streakSourceCoverage(streak, lastLandingMs, lastLandingFinishedMs) === 'rows-arrived'
}

export type ReadPathAlertReason = 'stall' | 'all-fault' | 'no-success'

export type StallCoverageBasis = 'source-backlog' | 'coverage-unknown-bearer-fresh'

export interface ReadPathDecision {
  fire: boolean
  reason: ReadPathAlertReason | null
  coverageBasis?: StallCoverageBasis
}

export interface DecideInput {
  runs: ReaderRun[]
  lastFleetEmitMs: number | null
  nowMs: number
}

export function decideReadPathAlert(input: DecideInput): ReadPathDecision {
  const { runs, lastFleetEmitMs, nowMs } = input

  const latest = runs[0]
  const started = latest ? (latest.devicesAttempted ?? latest.sessionsProcessed) : null
  if (
    latest &&
    started !== null &&
    latest.errors !== null &&
    started >= ALL_FAULT_MIN_SESSIONS &&
    latest.errors >= started
  ) {
    return { fire: true, reason: 'all-fault' }
  }

  const streak = zeroWriteStreak(runs)
  if (streak.length >= STALL_MIN_ZERO_RUNS) {
    const coverage = streakSourceCoverage(
      streak,
      lastLandingBeforeStreak(runs, streak),
      lastLandingFinishBeforeStreak(runs, streak),
    )
    if (coverage === 'rows-arrived') {
      return { fire: true, reason: 'stall', coverageBasis: 'source-backlog' }
    }
    if (coverage === 'unknown') {
      const fleetEmitting =
        lastFleetEmitMs !== null && nowMs - lastFleetEmitMs <= FLEET_EMITTING_FRESH_MS
      if (fleetEmitting) {
        return { fire: true, reason: 'stall', coverageBasis: 'coverage-unknown-bearer-fresh' }
      }
    }
  }

  if (runs.length > 0) {
    const hasRecentSuccess = runs.some(
      (r) => r.status === 'success' && nowMs - r.startedAtMs <= NO_SUCCESS_WINDOW_MS,
    )
    if (!hasRecentSuccess) {
      return { fire: true, reason: 'no-success' }
    }
  }

  return { fire: false, reason: null }
}

function reasonSummary(reason: ReadPathAlertReason, coverageBasis?: StallCoverageBasis): string {
  switch (reason) {
    case 'stall':
      return coverageBasis === 'coverage-unknown-bearer-fresh'
        ? `The OTel read path wrote 0 rows for ${STALL_MIN_ZERO_RUNS}+ runs while the fleet is still minting bearers, and the ingest-coverage probe could not measure — falling back to the bearer gate. Check the DCR metrics probe (Monitoring Reader on the DCR) and A2.1 telemetry-read.`
        : `The OTel read path wrote 0 rows for ${STALL_MIN_ZERO_RUNS}+ runs although rows arrived at the source (DCR RowsReceived_Count) and storage did not show them to be free of token usage — the reader looks stuck.`
    case 'all-fault':
      return 'The latest OTel read-path run errored on every session it processed — no attribution is landing.'
    case 'no-success':
      return `No successful OTel read-path run in the last ${Math.round(NO_SUCCESS_WINDOW_MS / 60000)} min — the reader cron looks dead or is failing every dispatch.`
  }
}

export interface ReadPathHealthResult {
  reason: ReadPathAlertReason | null
  alertsDispatched: number
  skippedExisting: number
  autoResolved: number
}

const RUN_LOAD_LIMIT = 20

export async function loadReaderRuns(
  db: PostgresJsDatabase<typeof schema>,
  limit: number = RUN_LOAD_LIMIT,
): Promise<ReaderRun[]> {
  const runRows = await db.execute<{
    status: string
    started_at_ms: string
    finished_at_ms: string | null
    usage_newest_at: string | null
    rows_affected: number | null
    sessions_processed: string | null
    devices_attempted: string | null
    errors: string | null
    source_coverage: string | null
    new_events_seen: string | null
  }>(sql`
    SELECT status,
           (EXTRACT(EPOCH FROM started_at) * 1000)::bigint::text AS started_at_ms,
           (EXTRACT(EPOCH FROM finished_at) * 1000)::bigint::text AS finished_at_ms,
           (result->'sourceCoverage'->'usageArrival'->>'newestSettledUsageAt') AS usage_newest_at,
           rows_affected,
           (result->>'sessionsProcessed') AS sessions_processed,
           (result->>'devicesAttempted') AS devices_attempted,
           (result->>'errors') AS errors,
           (result->'sourceCoverage'->>'status') AS source_coverage,
           (result->>'newEventsSeen') AS new_events_seen
      FROM worker_run
     WHERE worker_name = ${READER_WORKER}
       AND (result->>'scoped') IS DISTINCT FROM 'true'
       AND status <> 'running'
     ORDER BY started_at DESC, id DESC
     LIMIT ${limit}
  `)

  return [...runRows].map((r) => ({
    status: r.status,
    startedAtMs: Number(r.started_at_ms),
    finishedAtMs: r.finished_at_ms === null ? null : Number(r.finished_at_ms),
    usageNewestMs: instantMs(r.usage_newest_at),
    rowsAffected: r.rows_affected === null ? null : Number(r.rows_affected),
    sessionsProcessed: r.sessions_processed === null ? null : Number(r.sessions_processed),
    devicesAttempted: r.devices_attempted === null ? null : Number(r.devices_attempted),
    errors: r.errors === null ? null : Number(r.errors),
    sourceCoverage: normaliseCoverageStatus(r.source_coverage),
    newEventsSeen: r.new_events_seen === null ? null : Number(r.new_events_seen),
  }))
}

function instantMs(value: string | null): number | null {
  if (value === null) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function normaliseCoverageStatus(value: string | null): SourceCoverageStatus | null {
  return value === 'rows-arrived' || value === 'no-usage-waiting' || value === 'no-rows' || value === 'unknown'
    ? value
    : null
}

export async function loadLastFleetEmitMs(
  db: PostgresJsDatabase<typeof schema>,
): Promise<number | null> {
  const emitRows = await db.execute<{ last_ms: string | null }>(sql`
    SELECT (EXTRACT(EPOCH FROM MAX(last_bearer_at)) * 1000)::bigint::text AS last_ms
      FROM instance_attestation
  `)
  const lastRaw = [...emitRows][0]?.last_ms ?? null
  return lastRaw === null ? null : Number(lastRaw)
}

export async function runReadPathHealth(
  db: PostgresJsDatabase<typeof schema>,
  opts?: { now?: Date },
): Promise<ReadPathHealthResult> {
  const now = opts?.now ?? new Date()

  const runs = await loadReaderRuns(db)
  const lastFleetEmitMs = await loadLastFleetEmitMs(db)

  const decision = decideReadPathAlert({ runs, lastFleetEmitMs, nowMs: now.getTime() })

  if (!decision.fire) {
    const autoResolved = await clearCondition(db, 'read-path-stale', 'read-path')
    return { reason: null, alertsDispatched: 0, skippedExisting: 0, autoResolved }
  }

  const reason = decision.reason!
  const reported = await reportCondition(
    db,
    'read-path-stale',
    { key: 'read-path' },
    {
      line: 'TokenScope has stopped reading the usage devices send',
      reason,
      ...(decision.coverageBasis ? { coverageBasis: decision.coverageBasis } : {}),
      worker: READER_WORKER,
      summary: reasonSummary(reason, decision.coverageBasis),
      detectedAt: now.toISOString(),
      hint: 'The azure-monitor-read gatherer is not landing attribution while clients emit. Check the run-worker dispatch (worker_run + diagnostics), then force a full re-read with a one-off ACA job execution: DEEP_RESCAN=true against azure-monitor-read.',
    },
  )
  return {
    reason,
    alertsDispatched: reported.opened ? 1 : 0,
    skippedExisting: reported.opened ? 0 : 1,
    autoResolved: 0,
  }

}
