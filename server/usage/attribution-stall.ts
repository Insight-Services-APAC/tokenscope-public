import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import {
  loadReaderRuns,
  loadLastFleetEmitMs,
  zeroWriteStreak,
  streakSourceCoverage,
  lastLandingBeforeStreak,
  lastLandingFinishBeforeStreak,
  type StallCoverageBasis,
} from '../workers/read-path-health'
import type { SourceCoverageStatus } from '../azure/dcr-metrics'

type Db = PostgresJsDatabase<typeof schema>

export const OPS_ALERT_STALL_MINUTES_DEFAULT = 90

export function opsAlertStallMinutes(): number {
  const parsed = Number(process.env.OPS_ALERT_STALL_MINUTES)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : OPS_ALERT_STALL_MINUTES_DEFAULT
}

export interface AttributionStall {
  since: string
}

export interface StallRun {
  status: string
  startedAtMs: number
  rowsAffected: number | null
  sessionsProcessed: number | null
  sourceCoverage: SourceCoverageStatus | null
  finishedAtMs?: number | null
  usageNewestMs?: number | null
}

export interface StallDecisionInput {
  runs: StallRun[]
  lastFleetEmitMs: number | null
  nowMs: number
  stallMinutes: number
}

export interface StallVerdict extends AttributionStall {
  zeroRuns: number
  basis: StallCoverageBasis
}

export function decideAttributionStall(input: StallDecisionInput): StallVerdict | null {
  const { runs, lastFleetEmitMs, nowMs, stallMinutes } = input
  const windowMs = stallMinutes * 60_000

  const streak = zeroWriteStreak(runs)
  if (streak.length === 0) return null

  if (!streak.some((r) => r.status === 'success')) return null

  const oldest = streak[streak.length - 1]!
  if (oldest.startedAtMs > nowMs - windowMs) return null

  const coverage = streakSourceCoverage(
    streak,
    lastLandingBeforeStreak(runs, streak),
    lastLandingFinishBeforeStreak(runs, streak),
  )
  let basis: StallCoverageBasis
  if (coverage === 'rows-arrived') {
    basis = 'source-backlog'
  } else if (coverage === 'no-rows') {
    return null
  } else {
    const fleetEmitting = lastFleetEmitMs !== null && nowMs - lastFleetEmitMs <= windowMs
    if (!fleetEmitting) return null
    basis = 'coverage-unknown-bearer-fresh'
  }

  return { since: new Date(oldest.startedAtMs).toISOString(), zeroRuns: streak.length, basis }
}

// why(rls): global signal on the base db handle; a viewer-scoped read would give regions different stall verdicts
export async function attributionStall(
  db: Db,
  opts?: { now?: Date; stallMinutes?: number },
): Promise<AttributionStall | null> {
  const now = opts?.now ?? new Date()
  const stallMinutes = opts?.stallMinutes ?? opsAlertStallMinutes()

  const [runs, lastFleetEmitMs] = await Promise.all([loadReaderRuns(db), loadLastFleetEmitMs(db)])

  const verdict = decideAttributionStall({ runs, lastFleetEmitMs, nowMs: now.getTime(), stallMinutes })
  return verdict === null ? null : { since: verdict.since }
}
