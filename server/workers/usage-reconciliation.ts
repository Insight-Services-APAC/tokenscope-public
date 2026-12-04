import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { sourceWritesSql } from '../usage/source-writes'
import { reconcileUnaccountedUsage, type ReconcileUnaccountedResult } from '../usage/unaccounted-reconciliation'
import { drainUnaccountedRecomputeRequests, type RecomputeDrainResult } from '../usage/unaccounted-recompute'
import {
  detectOverEmission,
  sweepStrayQuarantines,
  type OverEmissionResult,
  type StrayQuarantineSweepResult,
} from '../usage/over-emission-detection'
import { notifyEscalatedOverEmission, type EscalationNotifyResult } from '../notifications/over-emission'

type Db = PostgresJsDatabase<typeof schema>

const TRAILING_DAYS = 35
export const ALWAYS_RECONCILED_PRIOR_DAYS = 2
const CHANGE_OVERLAP_MINUTES = 15

function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10)
}

export interface UsageReconciliationResult {
  mode: 'full' | 'changed'
  daysReconciled: number
  unaccounted: ReconcileUnaccountedResult
  overEmission: OverEmissionResult
  quarantineSweep: StrayQuarantineSweepResult
  escalationNotify: EscalationNotifyResult
  recomputeQueue: RecomputeDrainResult
}

interface DayWindow {
  startDate: string
  endDate: string
}

export function consecutiveDayWindows(days: readonly string[]): DayWindow[] {
  const out: DayWindow[] = []
  for (const day of [...new Set(days)].sort()) {
    const last = out[out.length - 1]
    const next = last ? new Date(`${last.endDate}T00:00:00.000Z`) : null
    if (next) next.setUTCDate(next.getUTCDate() + 1)
    if (last && next && utcDay(next) === day) last.endDate = day
    else out.push({ startDate: day, endDate: day })
  }
  return out
}

async function planDays(db: Db, window: DayWindow): Promise<{ mode: 'full' | 'changed'; windows: DayWindow[] }> {
  const full = { mode: 'full' as const, windows: [window] }
  const [state] = [
    ...(await db.execute<{ full_done: boolean; since: string | null }>(sql`
      SELECT EXISTS (SELECT 1 FROM kv_store
                      WHERE mount = 'usage-reconciliation' AND key = 'full-through'
                        AND value >= ((now() AT TIME ZONE 'UTC')::date)::text) AS full_done,
             (SELECT (MAX(started_at) - make_interval(mins => ${CHANGE_OVERLAP_MINUTES}))::text
                FROM worker_run
               WHERE worker_name = 'usage-reconciliation' AND status = 'success') AS since
    `)),
  ]
  if (!state?.full_done || state.since == null) return full

  const changed = await db.execute<{ day: string }>(sql`
    WITH writes AS (
      ${sourceWritesSql({
        since: sql`${state.since}::timestamptz`,
        days: { from: sql`${window.startDate}::date`, toInclusive: sql`${window.endDate}::date` },
        inputsOfRestOfDay: true,
      })}
    )
    SELECT DISTINCT day::text AS day FROM writes
    UNION
    SELECT DISTINCT (d::date)::text
      FROM session_quarantine sq,
           generate_series((sq.session_ts_start AT TIME ZONE 'UTC')::date,
                           (sq.session_ts_end AT TIME ZONE 'UTC')::date, interval '1 day') AS d
     WHERE sq.updated_at >= ${state.since}::timestamptz
       AND d::date >= ${window.startDate}::date AND d::date <= ${window.endDate}::date
    UNION
    SELECT (d::date)::text
      FROM generate_series(GREATEST(${window.endDate}::date - ${ALWAYS_RECONCILED_PRIOR_DAYS}::int, ${window.startDate}::date),
                           ${window.endDate}::date, interval '1 day') AS d
  `)
  return { mode: 'changed', windows: consecutiveDayWindows([...changed].map((r) => r.day)) }
}

export async function runUsageReconciliation(
  db: Db,
  opts?: { now?: Date },
): Promise<UsageReconciliationResult> {
  const now = opts?.now ?? new Date()
  const endDate = utcDay(now)
  const start = new Date(now)
  start.setUTCDate(start.getUTCDate() - (TRAILING_DAYS - 1))
  const startDate = utcDay(start)
  const plan = await planDays(db, { startDate, endDate })
  const quarantineSweep = await sweepStrayQuarantines(db)
  const windows =
    plan.mode === 'changed' && quarantineSweep.lifted > 0
      ? (await planDays(db, { startDate, endDate })).windows
      : plan.windows
  const escalationNotify = await notifyEscalatedOverEmission(db)
  const unaccounted: ReconcileUnaccountedResult = {
    rowsUpserted: 0,
    recordsWithDelta: 0,
    totalUnaccountedUsd: 0,
    staleDismissalsReturned: 0,
    staleSessionDismissalsReturned: 0,
    staleDismissalsMissingSnapshot: 0,
  }
  for (const [i, window] of windows.entries()) {
    const res = await reconcileUnaccountedUsage(db, { ...window, sweepDismissals: i === windows.length - 1 })
    unaccounted.rowsUpserted += res.rowsUpserted
    unaccounted.recordsWithDelta += res.recordsWithDelta
    unaccounted.totalUnaccountedUsd += res.totalUnaccountedUsd
    unaccounted.staleDismissalsReturned += res.staleDismissalsReturned
    unaccounted.staleSessionDismissalsReturned += res.staleSessionDismissalsReturned
    unaccounted.staleDismissalsMissingSnapshot += res.staleDismissalsMissingSnapshot
  }
  const recomputeQueue = await drainUnaccountedRecomputeRequests(db)
  const overEmission = await detectOverEmission(db, { startDate, endDate })
  if (plan.mode === 'full') {
    await db.execute(sql`
      INSERT INTO kv_store (mount, key, value)
      VALUES ('usage-reconciliation', 'full-through', ((now() AT TIME ZONE 'UTC')::date)::text)
      ON CONFLICT (mount, key)
      DO UPDATE SET value = GREATEST(kv_store.value, EXCLUDED.value), updated_at = now()
    `)
  }
  const daysReconciled = windows.reduce(
    (n, w) => n + Math.round((Date.parse(`${w.endDate}T00:00:00Z`) - Date.parse(`${w.startDate}T00:00:00Z`)) / 86_400_000) + 1,
    0,
  )
  return {
    mode: plan.mode,
    daysReconciled,
    unaccounted,
    overEmission,
    quarantineSweep,
    escalationNotify,
    recomputeQueue,
  }
}
