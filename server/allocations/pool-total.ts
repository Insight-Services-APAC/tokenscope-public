import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'

type AnyDb = PostgresJsDatabase<Record<string, unknown>>

export async function projectPoolCents(db: AnyDb, projectId: string, effective: string, baselineBudgetUsd: string): Promise<number> {
  const [topups] = await db.execute<{ total: string }>(sql`
    SELECT COALESCE(SUM(budget_usd), 0)::text AS total
    FROM allocation
    WHERE scope_type = 'project' AND scope_id = ${projectId}::uuid
      AND teammate_id IS NULL AND allocation_kind = 'top-up'
      AND effective && ${effective}::tstzrange
  `)
  return Math.round(Number(baselineBudgetUsd) * 100) + Math.round(Number(topups?.total ?? '0') * 100)
}
