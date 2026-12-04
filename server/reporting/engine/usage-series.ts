import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { ServerClock } from '../../../shared/reports/clock'
import type { DailyMetric, UsageSurfaceWeeklyCell } from '../../../shared/reports/types'
import { mergeWeeklyLaneRows, type UsageWindow } from '../params'
import { scopeSql, type UsageScope, rollupFrom } from './scope'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export async function fetchUsageWeeklyLanes(
  tx: Tx,
  scope: UsageScope,
  window: UsageWindow,
): Promise<UsageSurfaceWeeklyCell[]> {
  const rows = await tx.execute<{ week_start: string; tool: string | null; usd: string }>(sql`
    SELECT date_trunc('week', day::timestamp)::date::text AS week_start, tool,
           COALESCE(SUM(cost_usd), 0)::text AS usd
    FROM ${rollupFrom(scope, null)}
    WHERE ${scopeSql(scope)}
      AND day >= ${window.startIso.slice(0, 10)}::date AND day < ${window.endIso.slice(0, 10)}::date
    GROUP BY 1, tool
    ORDER BY 1`)
  return mergeWeeklyLaneRows(rows)
}

// why(rbac): the lane is aliased u and clamps must use u.-qualified columns, as scope.usageScope("u.teammate_id") builds them.
export async function fetchDailyMetrics(
  tx: Tx,
  scope: UsageScope,
  window: UsageWindow,
  clock: ServerClock,
): Promise<DailyMetric[]> {
  const startDate = window.startIso.slice(0, 10)
  const endDate = window.endIso.slice(0, 10)
  const settledThrough = clock.settledThrough
  const rows = await tx.execute<{
    day: string
    genuine: string
    tokens: string
    active_users: number
  }>(sql`
    WITH
    per_person AS (
      SELECT u.day AS day,
             u.teammate_id,
             SUM(u.cost_usd) AS genuine,
             SUM(u.tokens) AS tokens
      FROM ${rollupFrom(scope, 'u')}
      WHERE ${scopeSql(scope)}
        AND u.day >= ${startDate}::date
        AND u.day <  ${endDate}::date
      GROUP BY 1, 2
    ),
    agg AS (
      SELECT day,
             SUM(genuine) AS genuine,
             SUM(tokens) AS tokens,
             COUNT(*) FILTER (WHERE genuine > 0) AS active_users
      FROM per_person
      GROUP BY 1
    ),
    frontier AS (
      SELECT LEAST(
               ${endDate}::date - 1,
               GREATEST(${settledThrough}::date, (SELECT MAX(day) FROM agg))
             ) AS last_day
    ),
    days AS (
      SELECT g.day_ts::date AS day
      FROM frontier f,
           generate_series(
             ${startDate}::timestamp,
             f.last_day::timestamp,
             INTERVAL '1 day'
           ) AS g(day_ts)
    )
    SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
           COALESCE(a.genuine, 0)::text AS genuine,
           COALESCE(a.tokens, 0)::text AS tokens,
           COALESCE(a.active_users, 0)::int AS active_users
    FROM days d LEFT JOIN agg a ON a.day = d.day
    ORDER BY d.day`)
  return [...rows].map((r) => ({
    day: r.day,
    genuineUsd: Number(r.genuine),
    tokens: Number(r.tokens),
    activeUsers: Number(r.active_users),
  }))
}
