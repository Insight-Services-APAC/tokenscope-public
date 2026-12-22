import { sql } from 'drizzle-orm'
import { num } from '../complete-spend'
import { PROVIDER_CAPABILITIES, workKindOf, type WorkKind } from '../../../shared/usage/provider-capabilities'
import { resolveSource, type SpendTx } from './core'
import type { SpendQuery } from './types'

const REVIEW = PROVIDER_CAPABILITIES['copilot-code-review']
const INTERACTIVE = PROVIDER_CAPABILITIES['copilot-interactive']
const CLI = REVIEW.tools[0]!

export interface PersonWorkSpend {
  teammateId: string
  // why(invariant): null is money whose kind of work the provider does not give; it is kept so the rows add up to the total.
  kind: WorkKind | null
  usd: number
}

// why(invariant): review money sits inside the Copilot day, so it is taken out of that day, never added to it. A day GitHub prices per person and not per surface, or whose review money exceeds the day (a rollup behind a retag), stays whole and unsplit, by the rule spendBySurface applies.
export async function spendByWorkKind(tx: SpendTx, q: SpendQuery): Promise<PersonWorkSpend[]> {
  const src = resolveSource(q.scope, q.window)
  const people = q.scope.people
  const from = sql`(${q.window.startIso}::timestamptz AT TIME ZONE 'UTC')::date`
  const before = sql`(${q.window.endIso}::timestamptz AT TIME ZONE 'UTC')::date`
  // bounded-by: people × (tools + the Copilot day's parts)
  const rows = await tx.execute<{ teammate_id: string; tool: string; part: 'whole' | 'review' | 'interactive' | 'unsplit'; usd: string }>(sql`
    WITH lane AS (
      SELECT u.teammate_id, (u.ts_event AT TIME ZONE 'UTC')::date AS day, u.tool, SUM(u.cost_usd) AS usd
        FROM ${src.rows} u${people ? sql` JOIN teammate t ON t.id = u.teammate_id` : sql``}
       WHERE ${src.where}${people ? sql` AND ${people}` : sql``}
       GROUP BY 1, 2, 3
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
      SELECT l.teammate_id, l.tool, l.usd, COALESCE(r.usd, 0) AS review_usd,
             l.tool = ${CLI} AS cli,
             COALESCE(w.app_labels OR (w.priced_other AND r.teammate_id IS NULL), false)
               OR COALESCE(r.usd, 0) > l.usd + 0.005 AS unsplit
        FROM lane l
        LEFT JOIN review r ON l.tool = ${CLI} AND r.teammate_id = l.teammate_id AND r.day = l.day
        LEFT JOIN labels w ON l.tool = ${CLI} AND w.teammate_id = l.teammate_id AND w.day = l.day
    )
    SELECT c.teammate_id::text AS teammate_id, c.tool, p.part, SUM(p.usd)::text AS usd
      FROM cut c
     CROSS JOIN LATERAL (VALUES
        ('whole', CASE WHEN NOT c.cli THEN c.usd END),
        ('unsplit', CASE WHEN c.cli AND c.unsplit THEN c.usd END),
        ('review', CASE WHEN c.cli AND NOT c.unsplit THEN LEAST(c.review_usd, c.usd) END),
        ('interactive', CASE WHEN c.cli AND NOT c.unsplit THEN c.usd - LEAST(c.review_usd, c.usd) END)
     ) AS p(part, usd)
     WHERE p.usd <> 0
     GROUP BY 1, 2, 3
  `)
  const surfaceOf = { whole: null, unsplit: null, review: REVIEW.surface, interactive: INTERACTIVE.surface }
  return [...rows].map((r) => ({
    teammateId: r.teammate_id,
    kind: r.part === 'unsplit' ? null : workKindOf(r.tool, surfaceOf[r.part]),
    usd: num(r.usd),
  }))
}
