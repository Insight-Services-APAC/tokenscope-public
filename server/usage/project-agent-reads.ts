import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { m365Aggregates, m365DisclosureOf, rollupLive, type M365AggregateRow } from './m365-lane'
import { oneProjectRowsSql, type OneProjectReadOptions, type SpendWindow } from './complete-spend'

type AnyDb = PostgresJsDatabase<typeof schema> | PostgresJsDatabase<Record<string, unknown>>

export interface MonthActivitySpend {
  rows: { month: string; activity: string | null; costUsd: number }[]
  unpricedMonths: string[]
}

function monthActivityOf(list: (M365AggregateRow & { month: string; activity: string | null; cost_usd: string })[]): MonthActivitySpend {
  const months = new Set<string>()
  for (const r of list) for (const m of m365DisclosureOf(r)?.unpricedMonths ?? []) months.add(m)
  return {
    rows: list.map((r) => ({ month: r.month, activity: r.activity, costUsd: Number(r.cost_usd) })),
    unpricedMonths: [...months].sort(),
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
  const rows = await db.execute<M365AggregateRow & { month: string; activity: string | null; cost_usd: string }>(sql`
    SELECT to_char(u.ts_event AT TIME ZONE 'UTC', 'YYYY-MM') AS month, NULLIF(u.activity, '') AS activity,
           COALESCE(SUM(u.cost_usd), 0)::text AS cost_usd,
           ${m365Aggregates(sql`(u.ts_event AT TIME ZONE 'UTC')::date`)}
      FROM ${src.rows} u
     WHERE ${src.where}
     GROUP BY 1, NULLIF(u.activity, '')
  `)
  return monthActivityOf([...rows])
}

// why(perf): days before the refresh horizon come from the daily rollup, one row per month and kind of work.
export async function fetchProjectOlderMonthActivity(db: AnyDb, projectId: string, fromDay: string, beforeDay: string): Promise<MonthActivitySpend> {
  const rows = await db.execute<M365AggregateRow & { month: string; activity: string | null; cost_usd: string }>(sql`
    SELECT to_char(u.day, 'YYYY-MM') AS month, NULLIF(u.activity, '') AS activity,
           COALESCE(SUM(u.cost_usd), 0)::text AS cost_usd,
           ${m365Aggregates(sql`u.day`)}
      FROM ${rollupLive} u
     WHERE u.project_id = ${projectId}::uuid
       AND u.day >= ${fromDay}::date AND u.day < ${beforeDay}::date
     GROUP BY 1, NULLIF(u.activity, '')
  `)
  return monthActivityOf([...rows])
}

// why(invariant): an allocation is a period total, so each month gets the share of it that the days in that month make of the days it covers; the months of one allocation add back to it once. An allocation with no end is counted whole, as the frame budget does.
export async function fetchProjectMonthlyBudgets(db: AnyDb, projectId: string, firstMonth: string, lastMonth: string): Promise<Map<string, number>> {
  const rows = await db.execute<{ month: string; usd: string }>(sql`
    SELECT to_char(m, 'YYYY-MM') AS month,
           COALESCE(SUM(CASE
             WHEN a.id IS NULL THEN 0
             WHEN upper_inf(a.effective) THEN a.budget_usd
             WHEN upper(a.effective) = lower(a.effective) THEN 0
             ELSE a.budget_usd
                  * extract(epoch FROM (upper(x.overlap) - lower(x.overlap)))
                  / extract(epoch FROM (upper(a.effective) - lower(a.effective)))
           END), 0)::text AS usd
      FROM generate_series(${`${firstMonth}-01`}::date, ${`${lastMonth}-01`}::date, interval '1 month') m
      LEFT JOIN allocation a
        ON a.scope_type = 'project' AND a.scope_id = ${projectId}::uuid
       AND a.allocation_kind IN ('baseline', 'top-up')
       AND a.teammate_id IS NULL
       AND a.effective && tstzrange(m::timestamptz, (m + interval '1 month')::timestamptz, '[)')
      LEFT JOIN LATERAL (SELECT a.effective * tstzrange(m::timestamptz, (m + interval '1 month')::timestamptz, '[)') AS overlap) x ON TRUE
     GROUP BY 1
  `)
  return new Map([...rows].map((r) => [r.month, Number(r.usd)]))
}
