import { sql } from 'drizzle-orm'
import { num } from '../complete-spend'
import { m365CreditsSql } from '../m365-lane'
import { PROVIDER_CAPABILITIES, workKindOf, type WorkKind } from '../../../shared/usage/provider-capabilities'
import { leavesOutUnpriced, resolveSource, type SpendTx } from './core'
import type { SpendQuery } from './types'
import type { UsageScope } from '../../reporting/engine/scope'

const REVIEW = PROVIDER_CAPABILITIES['copilot-code-review']
const INTERACTIVE = PROVIDER_CAPABILITIES['copilot-interactive']
const CLI = REVIEW.tools[0]!

export interface PersonWorkSpend {
  teammateId: string
  // why(invariant): null is money whose kind of work the provider does not give; it is kept so the rows add up to the total.
  kind: WorkKind | null
  usd: number
  // why(invariant): this usage includes some with no price, so `usd` is a floor; at 0 it is unknown, never free.
  unpriced: boolean
}

// why(invariant): review money sits inside the Copilot day, so it is taken out of that day, never added to it. A day GitHub prices per person and not per surface, or whose review money exceeds the day (a rollup behind a retag), stays whole and unsplit, by the rule spendBySurface applies. Copilot usage with no price is on no known surface, so it is unsplit too.
// why(invariant): only the clamp's rows carry `credits`, so the scope must be a clamp.
export async function spendByWorkKind(tx: SpendTx, q: SpendQuery & { scope: { clamp: UsageScope } }): Promise<PersonWorkSpend[]> {
  const src = resolveSource(q.scope, q.window)
  const people = q.scope.people
  const from = sql`(${q.window.startIso}::timestamptz AT TIME ZONE 'UTC')::date`
  const before = sql`(${q.window.endIso}::timestamptz AT TIME ZONE 'UTC')::date`
  // bounded-by: people × (tools + the Copilot day's parts)
  const rows = await tx.execute<{ teammate_id: string; tool: string; part: 'whole' | 'review' | 'interactive' | 'unsplit'; usd: string; unpriced_tokens: string; unpriced_records: string; unpriced_credits: string }>(sql`
    WITH lane AS (
      SELECT u.teammate_id, (u.ts_event AT TIME ZONE 'UTC')::date AS day, u.tool, SUM(u.cost_usd) AS usd,
             COALESCE(SUM(u.unpriced_tokens), 0) AS unpriced_tokens, COALESCE(SUM(u.unpriced_records), 0) AS unpriced_records,
             COALESCE(SUM(${m365CreditsSql()}) FILTER (WHERE u.credits > 0), 0) AS credits
        FROM ${src.rows} u${people ? sql` JOIN teammate t ON t.id = u.teammate_id` : sql``}
       WHERE ${src.where}${people ? sql` AND ${people}` : sql``}
       GROUP BY 1, 2, 3
    ),
    -- why(perf): materialized, so the credit price is looked up once a day and not once a person and day
    credit_day AS MATERIALIZED (
      SELECT d.day::date AS day, public.m365_credit_usd(d.day::date) IS NULL AS no_price
        FROM generate_series(${from}, ${before} - 1, interval '1 day') AS d(day)
    ),
    review AS (
      SELECT uu.teammate_id, uu.day, SUM(uu.cost_usd) AS usd
        FROM unaccounted_usage uu
       WHERE uu.tool = ${CLI} AND uu.surface = ${REVIEW.surface} AND uu.day >= ${from} AND uu.day < ${before}
       GROUP BY 1, 2
    ),
    labels AS (
      SELECT v.teammate_id, v.day,
             bool_or(v.surfaces_used IS NOT NULL) AS app_labels,
             bool_or(v.surface <> ${INTERACTIVE.surface} AND v.usage_usd > 0) AS priced_other
        FROM v_copilot_surface_daily v
       WHERE v.tool = ${CLI} AND v.day >= ${from} AND v.day < ${before}
       GROUP BY 1, 2
    ),
    cut AS (
      SELECT l.teammate_id, l.tool, l.usd, l.unpriced_tokens, l.unpriced_records,
             CASE WHEN l.credits > 0 AND cd.no_price THEN l.credits ELSE 0 END AS unpriced_credits,
             COALESCE(r.usd, 0) AS review_usd,
             l.tool = ${CLI} AS cli,
             COALESCE(w.app_labels OR (w.priced_other AND r.teammate_id IS NULL), false)
               OR COALESCE(r.usd, 0) > l.usd + 0.005 AS unsplit
        FROM lane l
        LEFT JOIN credit_day cd ON cd.day = l.day
        LEFT JOIN review r ON l.tool = ${CLI} AND r.teammate_id = l.teammate_id AND r.day = l.day
        LEFT JOIN labels w ON l.tool = ${CLI} AND w.teammate_id = l.teammate_id AND w.day = l.day
    )
    SELECT c.teammate_id::text AS teammate_id, c.tool, p.part, COALESCE(SUM(p.usd), 0)::text AS usd,
           SUM(CASE WHEN p.holds_unpriced THEN c.unpriced_tokens ELSE 0 END)::text AS unpriced_tokens,
           SUM(CASE WHEN p.holds_unpriced THEN c.unpriced_records ELSE 0 END)::text AS unpriced_records,
           SUM(CASE WHEN p.holds_unpriced THEN c.unpriced_credits ELSE 0 END)::text AS unpriced_credits
      FROM cut c
     CROSS JOIN LATERAL (VALUES
        ('whole', CASE WHEN NOT c.cli THEN c.usd END, NOT c.cli),
        ('unsplit', CASE WHEN c.cli AND c.unsplit THEN c.usd END, c.cli),
        ('review', CASE WHEN c.cli AND NOT c.unsplit THEN LEAST(c.review_usd, c.usd) END, FALSE),
        ('interactive', CASE WHEN c.cli AND NOT c.unsplit THEN c.usd - LEAST(c.review_usd, c.usd) END, FALSE)
     ) AS p(part, usd, holds_unpriced)
     WHERE p.usd <> 0 OR (p.holds_unpriced AND (c.unpriced_tokens > 0 OR c.unpriced_records > 0 OR c.unpriced_credits > 0))
     GROUP BY 1, 2, 3
  `)
  const surfaceOf = { whole: null, unsplit: null, review: REVIEW.surface, interactive: INTERACTIVE.surface }
  return [...rows].map((r) => ({
    teammateId: r.teammate_id,
    kind: r.part === 'unsplit' ? null : workKindOf(r.tool, surfaceOf[r.part]),
    usd: num(r.usd),
    unpriced: leavesOutUnpriced({ unpricedTokens: num(r.unpriced_tokens), unpricedRecords: num(r.unpriced_records) }) || num(r.unpriced_credits) > 0,
  }))
}
