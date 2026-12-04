import { sql, type SQL } from 'drizzle-orm'

export type Lane = 'usage' | 'finance'

export type ReportScope<L extends Lane = Lane> =
  | { readonly kind: 'whole-company'; readonly lane: L }
  | {
      readonly kind: 'clamped'
      readonly lane: L
      readonly predicate: SQL
      readonly rollupSource?: SQL
    }

export type UsageScope = ReportScope<'usage'>
export type FinanceScope = ReportScope<'finance'>

// why(rbac): an unclamped scope only prevents a forgotten clamp; authorisation lives in the scope resolvers, not here.
export const wholeCompanyUsage: UsageScope = { kind: 'whole-company', lane: 'usage' }
export const wholeCompanyFinance: FinanceScope = { kind: 'whole-company', lane: 'finance' }

export function clampedUsage(predicate: SQL, rollupSource?: SQL): UsageScope {
  return rollupSource
    ? { kind: 'clamped', lane: 'usage', predicate, rollupSource }
    : { kind: 'clamped', lane: 'usage', predicate }
}

// why(perf): a UNION ALL of the OR's two halves lets each branch use its own index; the planner will not split the OR itself.
export function rollupFrom(scope: ReportScope, alias: 'u' | null): SQL {
  if (scope.kind === 'clamped' && scope.rollupSource) {
    return sql`(${scope.rollupSource}) AS ${sql.raw(alias ?? 'v_usage_rollup_current')}`
  }
  return alias ? sql.raw(`v_usage_rollup_current ${alias}`) : sql.raw('v_usage_rollup_current')
}

export function clampedFinance(predicate: SQL): FinanceScope {
  return { kind: 'clamped', lane: 'finance', predicate }
}

// why(perf): = ANY(ARRAY(subquery)) is an initplan the planner pushes into every arm; IN became a slower hash semi-join.
export function currentPlacementTeammates(
  teammateCol: string,
  placement: (regionCol: string, orgUnitCol: string) => SQL,
): SQL {
  return sql`${sql.raw(teammateCol)} = ANY(ARRAY(SELECT pt.id FROM teammate pt WHERE ${placement('pt.region_id', 'pt.org_unit_id')}))`
}

// why(security): the fragment is parenthesised so a top-level OR cannot re-associate with the window and return history.
export function scopeSql(scope: ReportScope): SQL {
  return scope.kind === 'clamped' ? sql`(${scope.predicate})` : sql`TRUE`
}
