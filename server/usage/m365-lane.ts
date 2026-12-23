import { sql, type SQL } from 'drizzle-orm'
import { M365_COPILOT_TOOL, m365IncompleteNote, type M365Disclosure } from '../../shared/usage/microsoft-surface'

export function m365CreditsSql(tool: SQL = sql`u.tool`, credits: SQL = sql`u.credits`): SQL {
  return sql`CASE WHEN ${tool} = ${M365_COPILOT_TOOL} THEN ${credits} END`
}

// why(perf): m365_credit_usd() is SECURITY DEFINER, so Postgres can't inline it, and `NULL > 0 AND f()` still calls f() because NULL AND x waits on x. A non-M365 row's credits are NULL, so a flat AND called the function once per Claude, Copilot or Codex row. The nested CASE calls it only for rows that carry credits.
function whenCreditsUnpriced(day: SQL, credits: SQL, then: SQL): SQL {
  return sql`CASE WHEN ${credits} > 0 THEN CASE WHEN public.m365_credit_usd(${day}) IS NULL THEN ${then} END END`
}

export function m365UnpricedCreditsSql(day: SQL, credits: SQL = m365CreditsSql()): SQL {
  return whenCreditsUnpriced(day, credits, credits)
}

// why(invariant): the one test for "this lane row (alias u) leaves out usage with no price", tokens and records a rate card could not price and Microsoft credits in a month with no credit price; a sum over such a row is a floor.
export function rowLeavesOutPriceSql(): SQL {
  return sql`(COALESCE(u.unpriced_tokens, 0) + COALESCE(u.unpriced_records, 0) > 0
              OR COALESCE(${m365UnpricedCreditsSql(sql`(u.ts_event AT TIME ZONE 'UTC')::date`)}, 0) > 0)`
}

export function m365UnpricedMonthSql(day: SQL, credits: SQL = m365CreditsSql()): SQL {
  return whenCreditsUnpriced(day, credits, sql`to_char(${day}, 'YYYY-MM')`)
}

export interface M365AggregateRow extends Record<string, unknown> {
  m365_credits: string | null
  m365_unpriced_credits: string | null
  m365_unpriced_months: string[] | null
}

export function m365Aggregates(day: SQL, credits: SQL = m365CreditsSql()): SQL {
  return sql`COALESCE(SUM(${credits}), 0)::text AS m365_credits,
           COALESCE(SUM(${m365UnpricedCreditsSql(day, credits)}), 0)::text AS m365_unpriced_credits,
           array_agg(DISTINCT ${m365UnpricedMonthSql(day, credits)}) FILTER (WHERE ${m365UnpricedMonthSql(day, credits)} IS NOT NULL) AS m365_unpriced_months`
}

export function m365DisclosureOf(r: M365AggregateRow | undefined): M365Disclosure | undefined {
  const credits = Number(r?.m365_credits ?? 0)
  if (!r || !(credits > 0)) return undefined
  return {
    credits,
    unpricedCredits: Number(r.m365_unpriced_credits ?? 0),
    unpricedMonths: [...(r.m365_unpriced_months ?? [])].sort(),
  }
}

export function mergeM365Disclosures(parts: ReadonlyArray<M365Disclosure | undefined>): M365Disclosure | undefined {
  const live = parts.filter((p): p is M365Disclosure => !!p)
  if (live.length === 0) return undefined
  return {
    credits: live.reduce((a, p) => a + p.credits, 0),
    unpricedCredits: live.reduce((a, p) => a + p.unpricedCredits, 0),
    unpricedMonths: [...new Set(live.flatMap((p) => p.unpricedMonths))].sort(),
  }
}

export const isM365Tool = (tool: string | null | undefined): boolean => tool === M365_COPILOT_TOOL

export function withM365Incomplete(r: M365AggregateRow | undefined): { dollarsIncomplete?: string } {
  const note = m365IncompleteNote(m365DisclosureOf(r)?.unpricedMonths)
  return note ? { dollarsIncomplete: note } : {}
}

export const liveOf = (relation: string): SQL =>
  sql.raw(`(SELECT * FROM ${relation} WHERE tool <> '${M365_COPILOT_TOOL}' OR (SELECT public.m365_usage_visible()))`)

export const rollupLive: SQL = liveOf('usage_rollup_daily')

export const unitDailyLive: SQL = liveOf('usage_unit_daily')
