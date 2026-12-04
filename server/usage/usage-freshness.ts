import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import type { UsageFreshness } from '../../shared/reports/types'

type Tx = PostgresJsDatabase<typeof schema>

const RUN_EVERY_MS = 15 * 60_000
export const USAGE_LATE_AFTER_MS = 2 * RUN_EVERY_MS + 5 * 60_000

// why(perf): selected inside a route's existing one-row statement to spare the volume gate a statement
export const usageCountedThroughSql = sql`(
  SELECT to_char(
           LEAST(r.finished_at,
                 (SELECT MIN(first_marked_at) FROM usage_unit_dirty),
                 (SELECT MIN(requested_at) FROM usage_rollup_refresh),
                 (SELECT MIN(requested_at) FROM usage_rollup_rebuild)) AT TIME ZONE 'UTC',
           'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    FROM (SELECT finished_at FROM worker_run
           WHERE worker_name = 'usage-rollup' AND status = 'success'
           ORDER BY started_at DESC
           LIMIT 1) r)`

export function usageFreshnessAt(countedThrough: string | null, now: Date): UsageFreshness {
  return {
    countedThrough,
    now: now.toISOString(),
    late: countedThrough === null || now.getTime() - Date.parse(countedThrough) > USAGE_LATE_AFTER_MS,
  }
}

export async function fetchUsageFreshness(tx: Tx, now: Date): Promise<UsageFreshness> {
  const [row] = [
    ...(await tx.execute<{ counted_through: string | null }>(
      sql`SELECT ${usageCountedThroughSql} AS counted_through`,
    )),
  ]
  return usageFreshnessAt(row?.counted_through ?? null, now)
}
