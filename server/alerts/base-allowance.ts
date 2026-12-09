import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { consola } from 'consola'
import { clearUnseen, reportCondition, startRun } from './engine'
import { baseAllowanceUsd } from '../utils/base-allowance'
import { getUnallocatedSummary } from '../utils/me-queries'
import { resolveEveryoneGate, resolveRollupCoverage, resolveRollupGate } from '../usage/rollup-gate'
import { liveOf } from '../usage/m365-lane'
import { m365SessionCostSql } from '../m365/sessions'
import { monthToDateWindow } from '../utils/period'
import { resolveServerClock } from '../../shared/reports/clock'

type Db = PostgresJsDatabase<Record<string, unknown>>

export const BASE_ALLOWANCE_NEAR_SHARE = 0.8
const KIND = 'base-allowance' as const
// why(invariant): the coverage read asks about one person's queued work; the everyone gate reads that itself, so no real person is named.
const NO_PERSON = '00000000-0000-0000-0000-000000000000'

export type AllowanceState = 'under' | 'near' | 'over'

// why(invariant): Home's "Above the cap" compares the same figure with '>', so a person at exactly the allowance is near, not over; whole cents keep the 80% line out of float error.
export function allowanceState(unallocatedUsd: number, allowanceUsd: number): AllowanceState {
  const used = Math.round(unallocatedUsd * 100)
  const cap = Math.round(allowanceUsd * 100)
  if (cap <= 0) return 'under'
  if (used > cap) return 'over'
  return used * 5 >= cap * 4 ? 'near' : 'under'
}

export function allowanceLine(state: 'near' | 'over', unallocatedUsd: number, allowanceUsd: number): string {
  const usd = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' })
  return state === 'over'
    ? `Your usage on no project is ${usd(unallocatedUsd)} this month, over the ${usd(allowanceUsd)} base allowance. Nothing is blocked: tag it to a project, or ask for a project budget`
    : `Your usage on no project is ${Math.floor((unallocatedUsd / allowanceUsd) * 100)}% of the ${usd(allowanceUsd)} base allowance this month. Nothing is blocked: tag it to a project, or ask for a project budget`
}

// why(invariant): the resolved view rounds each row to six decimals before it is summed, so each row may read up to this much lower than the per-person figure.
const ROW_ROUNDING_USD = 0.000001

// why(perf): only people whose usage on no project this month could reach the near line need the per-person read (about 13 ms each); reading everyone took 143 s a pass on the 14,000-person volume estate, and the month of the resolved view alone took most of the 94 s left. Settled days come from the rollup (built from that same view, one row per person, day and dimension), the unsettled tail and the people the rollup cannot vouch for from the view. The sum is an upper bound of what the per-person read finds (its shares only shrink a row's cost, and the view already carries the unaccounted and Microsoft session rows), and half the near line is kept as slack for rows priced a little differently.
async function candidates(
  db: Db,
  window: { startIso: string; endIso: string },
  allowanceUsd: number,
): Promise<Array<{ teammate_id: string; region_id: string | null }>> {
  const floorUsd = allowanceUsd * BASE_ALLOWANCE_NEAR_SHARE * 0.5
  // why(invariant): the gate and the sums read one snapshot, so a tag written between them cannot leave the rollup vouching for a day the view has since moved past.
  return db.transaction(async (tx) => candidatesIn(tx as unknown as Db, window, floorUsd), { isolationLevel: 'repeatable read', accessMode: 'read only' })
}

async function candidatesIn(
  db: Db,
  window: { startIso: string; endIso: string },
  floorUsd: number,
): Promise<Array<{ teammate_id: string; region_id: string | null }>> {
  const coverage = await resolveRollupCoverage(db, window.endIso, NO_PERSON)
  const gate = await resolveEveryoneGate(db, coverage, window)
  const startDay = window.startIso.slice(0, 10)
  const liveFrom = gate === null ? window.startIso : new Date(Date.parse(`${gate.settledThrough}T00:00:00.000Z`) + 86_400_000).toISOString()
  const live = (from: SQL, who: SQL) => sql`
      SELECT u.teammate_id, SUM(u.cost_usd) AS cost, COUNT(*) AS n FROM ${liveOf('v_resolved_usage')} u
       WHERE u.project_id IS NULL AND u.ts_event >= ${from} AND u.ts_event < ${window.endIso}::timestamptz${who}
       GROUP BY u.teammate_id`
  // why(invariant): Home counts a Microsoft session by its day, and a session's first event can fall before the month it is billed to, so the sessions are also summed by day; counting one twice only widens the candidates.
  const arms: SQL[] = [
    live(sql`${liveFrom}::timestamptz`, sql``),
    sql`
      SELECT ms.teammate_id, SUM(${m365SessionCostSql(sql`ms`)}) AS cost, COUNT(*) AS n FROM m365_session ms
       WHERE ms.project_id IS NULL AND ms.day >= ${startDay}::date AND ms.day <= ${window.endIso.slice(0, 10)}::date
       GROUP BY ms.teammate_id`,
  ]
  if (gate !== null) {
    const apart = sql`${sql.param(gate.apart as string[])}::uuid[]`
    arms.push(sql`
      SELECT r.teammate_id, SUM(r.cost_usd) AS cost, SUM(r.record_count) AS n FROM usage_rollup_daily r
       WHERE r.project_id IS NULL AND r.day >= ${startDay}::date AND r.day <= ${gate.settledThrough}::date
         AND r.teammate_id <> ALL(${apart})
       GROUP BY r.teammate_id`)
    if (gate.apart.length > 0) {
      arms.push(live(sql`${window.startIso}::timestamptz`, sql` AND u.ts_event < ${liveFrom}::timestamptz AND u.teammate_id = ANY(${apart})`))
    }
  }
  const rows = await db.execute<{ teammate_id: string; region_id: string | null }>(sql`
    SELECT c.teammate_id::text AS teammate_id, t.region_id::text AS region_id FROM (
      ${sql.join(arms, sql` UNION ALL `)}
    ) c
    JOIN teammate t ON t.id = c.teammate_id AND t.signed_in_at IS NOT NULL
    GROUP BY c.teammate_id, t.region_id
    HAVING SUM(COALESCE(c.cost, 0)) + SUM(c.n) * ${ROW_ROUNDING_USD} >= ${floorUsd}`)
  return [...rows]
}

export interface BaseAllowanceResult {
  scanned: number
  open: number
  cleared: number
  failed: number
}

export async function evaluateBaseAllowance(db: Db, now: Date): Promise<BaseAllowanceResult> {
  const runStarted = await startRun(db)
  const clock = resolveServerClock(now)
  const month = clock.today.slice(0, 7)
  const window = monthToDateWindow(now)
  const allowance = Number((await baseAllowanceUsd(db)).toFixed(2))
  let scanned = 0
  let open = 0
  let failed = 0
  const kept: string[] = []

  if (allowance > 0) {
    for (const { teammate_id: teammateId, region_id: regionId } of await candidates(db, window, allowance)) {
      scanned += 1
      const key = `${KIND}:${teammateId}:${month}`
      try {
        // why(invariant): the person's gate and the figure it governs are one snapshot, as the candidate read is.
        const { unallocated } = await db.transaction(
          async (tx) => {
            const rdb = tx as unknown as Db
            const gate = await resolveRollupGate(rdb, window, window.endIso, teammateId)
            return getUnallocatedSummary(rdb, teammateId, window.startIso, allowance, window.endIso, gate)
          },
          { isolationLevel: 'repeatable read', accessMode: 'read only' },
        )
        const total = Number(unallocated.total_cost_usd)
        const state = allowanceState(total, allowance)
        if (state === 'under') continue
        await reportCondition(
          db,
          KIND,
          { key, teammateId, regionId },
          {
            line: allowanceLine(state, total, allowance),
            href: '/#worklist',
            month,
            unallocatedUsd: total,
            allowanceUsd: allowance,
            over: state === 'over',
            as_of: clock.now,
          },
        )
        open += 1
      } catch (err) {
        // why(invariant): a person whose figure could not be read keeps the alert they have; clearing on a read failure would tell them the problem went away.
        failed += 1
        kept.push(key)
        consola.error('[base-allowance] could not read one person\'s figure', err instanceof Error ? err.name : '')
      }
    }
  }
  if (kept.length > 0) {
    await db.execute(sql`
      UPDATE alert_condition SET last_seen_at = clock_timestamp()
       WHERE kind = ${KIND} AND cleared_at IS NULL AND subject_key = ANY(${sql.param(kept)}::text[])`)
  }
  const cleared = await clearUnseen(db, KIND, runStarted)
  return { scanned, open, cleared, failed }
}
