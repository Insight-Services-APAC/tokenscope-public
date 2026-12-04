import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { UsageBudgetCoverage } from '#shared/reports/types'
import type { UsageWindow } from '../params'
import { scopeSql, type UsageScope, rollupFrom } from './scope'

type Tx = PostgresJsDatabase<Record<string, unknown>>

const num = (v: unknown): number => Number(v ?? 0)

// why(rbac): the lane is aliased u and clamps must use u.-qualified columns, since the query left-joins a second relation.
export async function fetchUsageBudgetCoverage(
  tx: Tx,
  scope: UsageScope,
  window: UsageWindow,
  scopeLabel: string | null,
): Promise<UsageBudgetCoverage> {
  const [row] = [
    ...(await tx.execute<{
      total: string
      budgeted: string
      tagged_no_budget: string
      untagged: string
      untaggable: string
    }>(sql`
      WITH budgeted_project AS (
        SELECT DISTINCT al.scope_id AS project_id
          FROM allocation al
         WHERE al.scope_type = 'project'
           AND al.teammate_id IS NULL
           AND al.allocation_kind IN ('baseline', 'top-up')
           AND al.budget_usd > 0
           AND al.effective && tstzrange(${window.startIso}::timestamptz, ${window.endIso}::timestamptz, '[)')
      )
      SELECT COALESCE(SUM(u.cost_usd), 0)::text AS total,
             COALESCE(SUM(u.cost_usd) FILTER (
               WHERE u.project_id IS NOT NULL AND bp.project_id IS NOT NULL), 0)::text AS budgeted,
             COALESCE(SUM(u.cost_usd) FILTER (
               WHERE u.project_id IS NOT NULL AND bp.project_id IS NULL), 0)::text AS tagged_no_budget,
             COALESCE(SUM(u.cost_usd) FILTER (
               WHERE u.project_id IS NULL AND u.usage_provenance <> 'provider-usage'), 0)::text AS untagged,
             COALESCE(SUM(u.cost_usd) FILTER (
               WHERE u.project_id IS NULL AND u.usage_provenance = 'provider-usage'), 0)::text AS untaggable
        FROM ${rollupFrom(scope, 'u')}
        LEFT JOIN budgeted_project bp ON bp.project_id = u.project_id
       WHERE ${scopeSql(scope)}
         AND u.day >= ${window.startIso.slice(0, 10)}::date
         AND u.day <  ${window.endIso.slice(0, 10)}::date`)),
  ]
  return {
    scopeLabel,
    totalUsd: num(row?.total),
    budgetedUsd: num(row?.budgeted),
    taggedNoBudgetUsd: num(row?.tagged_no_budget),
    untaggedUsd: num(row?.untagged),
    untaggableUsd: num(row?.untaggable),
  }
}
