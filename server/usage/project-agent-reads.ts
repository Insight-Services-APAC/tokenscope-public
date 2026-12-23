import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { m365Aggregates, m365DisclosureOf, rollupLive, type M365AggregateRow } from './m365-lane'
import { oneProjectRowsSql, type OneProjectReadOptions, type SpendWindow } from './complete-spend'
import { activityKey, activityLabel } from './activity-key'
import { leavesOutUnpriced } from './spend'
import { projectMonthBudget } from '../projects/pool-month'

type AnyDb = PostgresJsDatabase<typeof schema> | PostgresJsDatabase<Record<string, unknown>>

export interface MonthActivitySpend {
  rows: { month: string; activity: string | null; costUsd: number }[]
  unpricedMonths: string[]
  // why(invariant): the months holding usage that no rate priced, by the spend layer's own rule; their money is a lower bound. Apart from unpricedMonths, which are the months with no Microsoft credit price.
  lowerBoundMonths: string[]
}

type MonthActivityRow = M365AggregateRow & { month: string; activity: string | null; cost_usd: string; unpriced_tokens: string; unpriced_records: string }

const UNPRICED_COLS = sql`COALESCE(SUM(u.unpriced_tokens), 0)::text AS unpriced_tokens,
           COALESCE(SUM(u.unpriced_records), 0)::text AS unpriced_records,`

function monthActivityOf(list: MonthActivityRow[]): MonthActivitySpend {
  const months = new Set<string>()
  for (const r of list) for (const m of m365DisclosureOf(r)?.unpricedMonths ?? []) months.add(m)
  return {
    rows: list.map((r) => ({ month: r.month, activity: r.activity, costUsd: Number(r.cost_usd) })),
    unpricedMonths: [...months].sort(),
    lowerBoundMonths: [
      ...new Set(
        list
          .filter((r) => leavesOutUnpriced({ unpricedTokens: Number(r.unpriced_tokens), unpricedRecords: Number(r.unpriced_records) }))
          .map((r) => r.month),
      ),
    ].sort(),
  }
}

// why(invariant): the same rows as the project's other spend reads (one lane, one window), grouped by UTC month and kind of work, so the monthly parts add up to the project total.
export async function completeProjectSpendByMonthActivity(
  db: AnyDb,
  projectId: string,
  window: SpendWindow,
  opts: OneProjectReadOptions = {},
): Promise<MonthActivitySpend> {
  const src = oneProjectRowsSql(projectId, window, opts.assigned, opts.own)
  const rows = await db.execute<MonthActivityRow>(sql`
    SELECT g.*, ${activityLabel(sql`g.k`)} AS activity FROM (
    SELECT to_char(u.ts_event AT TIME ZONE 'UTC', 'YYYY-MM') AS month, ${activityKey(sql`u.activity`)} AS k,
           COALESCE(SUM(u.cost_usd), 0)::text AS cost_usd,
           ${UNPRICED_COLS}
           ${m365Aggregates(sql`(u.ts_event AT TIME ZONE 'UTC')::date`)}
      FROM ${src.rows} u
     WHERE ${src.where}
     GROUP BY 1, ${activityKey(sql`u.activity`)}
    ) g
  `)
  return monthActivityOf([...rows])
}

// why(perf): days before the refresh horizon come from the daily rollup, one row per month and kind of work.
export async function fetchProjectOlderMonthActivity(db: AnyDb, projectId: string, fromDay: string, beforeDay: string): Promise<MonthActivitySpend> {
  const rows = await db.execute<MonthActivityRow>(sql`
    SELECT g.*, ${activityLabel(sql`g.k`)} AS activity FROM (
    SELECT to_char(u.day, 'YYYY-MM') AS month, ${activityKey(sql`u.activity`)} AS k,
           COALESCE(SUM(u.cost_usd), 0)::text AS cost_usd,
           ${UNPRICED_COLS}
           ${m365Aggregates(sql`u.day`)}
      FROM ${rollupLive} u
     WHERE u.project_id = ${projectId}::uuid
       AND u.day >= ${fromDay}::date AND u.day < ${beforeDay}::date
     GROUP BY 1, ${activityKey(sql`u.activity`)}
    ) g
  `)
  return monthActivityOf([...rows])
}

// why(invariant): a budget is an amount a month, so each UTC calendar month gets that month's budget in full (poolRowsOfMonth), with no share by days; one with no end counts in every month from its start, and an empty range touches no month.
export async function fetchProjectMonthlyBudgets(db: AnyDb, projectId: string, firstMonth: string, lastMonth: string): Promise<Map<string, number>> {
  const rows = await db.execute<{ month: string; usd: string }>(sql`
    SELECT to_char(m.mstart, 'YYYY-MM') AS month, COALESCE(${projectMonthBudget(sql`${projectId}::uuid`, sql`m.mstart`)}, 0)::text AS usd
      FROM generate_series(${`${firstMonth}-01`}::date::timestamp, ${`${lastMonth}-01`}::date::timestamp, interval '1 month') AS m(mstart)
  `)
  return new Map([...rows].map((r) => [r.month, Number(r.usd)]))
}
