import { sql, type SQL } from 'drizzle-orm'
import { ladderSharesSql } from '../ladder'
import { num } from '../complete-spend'
import { PROVIDER_CAPABILITIES } from '../../../shared/usage/provider-capabilities'
import { COPILOT_SURFACE_LABELS, type CopilotSurface } from '../../../shared/usage/copilot-surface'
import { readFloor, resolveSource, type SpendTx } from './core'
import type { SpendQuery, SpendResult, SpendRow } from './types'

const CLI = PROVIDER_CAPABILITIES['copilot-code-review'].tools[0]!
const AGENT = PROVIDER_CAPABILITIES['copilot-coding-agent'].tools[0]!
const REVIEW_SURFACE = PROVIDER_CAPABILITIES['copilot-code-review'].surface!
const AGENT_SURFACE = PROVIDER_CAPABILITIES['copilot-coding-agent'].surface! as CopilotSurface
const INTERACTIVE_SURFACE = PROVIDER_CAPABILITIES['copilot-interactive'].surface! as CopilotSurface

const surfaceLabel = (k: CopilotSurface): string => COPILOT_SURFACE_LABELS[k]

export const UNSPLIT_KEY = 'unsplit'
export type SurfaceKey = CopilotSurface | typeof UNSPLIT_KEY
export const UNSPLIT_APP_DAY = 'app-priced-day'
export const UNSPLIT_STALE = 'stale-rollup'

export interface SurfacePersonDay {
  teammateId: string
  day: string
  // why(invariant): the lane row's kind of work when the read asked for it (`byActivity`), '' when the row has none or the read did not ask.
  activity: string
  surface: SurfaceKey
  usd: number
}

// why(provider): the lane tools whose money is cut into surfaces; the interactive tool's App label is a day-grain row of its own and is not one of them.
export const SURFACE_SPLIT_TOOLS: readonly string[] = [CLI, AGENT]

const CAP_KEY = {
  [INTERACTIVE_SURFACE]: 'copilot-interactive',
  [REVIEW_SURFACE]: 'copilot-code-review',
  [AGENT_SURFACE]: 'copilot-coding-agent',
} as Record<CopilotSurface, SpendRow['sources'][number]>

// why(provider): a review row tagged to the project counts whole, an untagged one by the project's share on the ladder; for a person it is their whole row.
function reviewMoneySql(q: SpendQuery, byActivity: boolean): SQL {
  const w = q.window
  const act = byActivity ? sql`COALESCE(uu.activity, '')` : sql`''::text`
  const day = sql`(uu.day::timestamp AT TIME ZONE 'UTC') >= ${w.startIso}::timestamptz AND (uu.day::timestamp AT TIME ZONE 'UTC') < ${w.endIso}::timestamptz`
  if (q.scope.teammateId) {
    return sql`
      SELECT uu.teammate_id, uu.day, ${act} AS activity, SUM(uu.cost_usd) AS review_usd
        FROM unaccounted_usage uu
       WHERE uu.teammate_id = ${q.scope.teammateId}::uuid AND uu.tool = ${CLI} AND uu.surface = ${REVIEW_SURFACE} AND ${day}
       GROUP BY 1, 2, 3`
  }
  const projectId = q.scope.projectIds![0]!
  return sql`
      SELECT uu.teammate_id, uu.day, ${act} AS activity,
             SUM(CASE WHEN uu.project_id = ${projectId}::uuid THEN uu.cost_usd
                      ELSE uu.cost_usd * COALESCE(sh.pct, 0) / 100 END) AS review_usd
        FROM unaccounted_usage uu
        LEFT JOIN LATERAL (
          SELECT SUM(s.pct) AS pct
            FROM ${ladderSharesSql(sql`uu.teammate_id`, sql`uu.tool`, sql`uu.day`)} s
           WHERE s.project_id = ${projectId}::uuid AND s.live
        ) sh ON uu.project_id IS NULL AND uu.project_basis IS DISTINCT FROM 'person-none'
       WHERE uu.tool = ${CLI} AND uu.surface = ${REVIEW_SURFACE} AND ${day}
         AND (uu.project_id = ${projectId}::uuid OR (uu.project_id IS NULL AND sh.pct IS NOT NULL))
       GROUP BY 1, 2, 3`
}

interface SurfaceCut extends Record<string, unknown> {
  teammate_id: string
  day: string
  activity: string
  agent: string
  app_day: string
  stale: string
  review: string
  interactive: string
}

// why(perf): a large project's month is 18,000 person-days, and rendering them all as JSON was the largest single part of the read; a caller that shows only the totals (`totalsOnly`) gets them added up by the database, one row, from the same cut.
export async function spendBySurface(tx: SpendTx, q: SpendQuery, opts: { totalsOnly: true }): Promise<SpendResult>
export async function spendBySurface(tx: SpendTx, q: SpendQuery, opts?: { byActivity?: boolean }): Promise<SpendResult & { personDays: SurfacePersonDay[] }>
export async function spendBySurface(
  tx: SpendTx,
  q: SpendQuery,
  opts: { byActivity?: boolean; totalsOnly?: boolean } = {},
): Promise<SpendResult & { personDays: SurfacePersonDay[] }> {
  const byActivity = opts.byActivity === true
  const totalsOnly = opts.totalsOnly === true
  const actCol = byActivity ? sql`COALESCE(u.activity, '')` : sql`''::text`
  if (!q.scope.teammateId && q.scope.projectIds?.length !== 1) {
    throw new Error('spendBySurface reads one project or one person')
  }
  const src = resolveSource(q.scope, q.window)
  const people = q.scope.people
  const w = q.window
  // why(perf): the lane's days, the review money and the unsplit flags answer one question and share their person-days, so they are one statement. They meet by UNION ALL and GROUP BY, not by joins: Postgres guesses one review row, and a nested loop over a large project's person-days could follow from that guess.
  const [cuts, floor] = await Promise.all([
    tx.execute<SurfaceCut>(sql`
      WITH lane AS (
        SELECT u.teammate_id, (u.ts_event AT TIME ZONE 'UTC')::date AS day, ${actCol} AS activity,
               COALESCE(SUM(u.cost_usd) FILTER (WHERE u.tool = ${CLI}), 0) AS cli_usd,
               COALESCE(SUM(u.cost_usd) FILTER (WHERE u.tool = ${AGENT}), 0) AS agent_usd,
               bool_or(u.tool = ${CLI}) AS has_cli
          FROM ${src.rows} u${people ? sql` JOIN teammate t ON t.id = u.teammate_id` : sql``}
         WHERE ${src.where} AND u.tool IN (${CLI}, ${AGENT})${people ? sql` AND ${people}` : sql``}
         GROUP BY 1, 2, 3
      ),
      review AS (${reviewMoneySql(q, byActivity)}),
      -- why(provider): any App label says the person's money is not priced per surface; priced money on another surface with no review row of its own says the same. Asked per person-day so only those days drop out.
      w AS (
        SELECT v.teammate_id, v.day,
               bool_or(v.surfaces_used IS NOT NULL) AS app_labels,
               bool_or(v.surface <> ${INTERACTIVE_SURFACE} AND v.usage_usd > 0) AS priced_other
          FROM v_copilot_surface_daily v
         WHERE v.tool = ${CLI}
           AND v.teammate_id = ANY (ARRAY(SELECT DISTINCT l.teammate_id FROM lane l WHERE l.has_cli))
           AND v.day >= (${w.startIso}::timestamptz AT TIME ZONE 'UTC')::date
           AND v.day <= ((${w.endIso}::timestamptz - interval '1 microsecond') AT TIME ZONE 'UTC')::date
         GROUP BY v.teammate_id, v.day
      ),
      cell AS (
        SELECT p.teammate_id, p.day, p.activity,
               SUM(p.cli_usd) AS cli_usd, SUM(p.agent_usd) AS agent_usd, SUM(p.review_usd) AS review_usd,
               -- why(invariant): the flag is the person-day's, so it reaches every kind of work of that day.
               bool_or(bool_or(p.unsplit)) OVER (PARTITION BY p.teammate_id, p.day) AS unsplit
          FROM (
            SELECT l.teammate_id, l.day, l.activity, l.cli_usd, l.agent_usd, 0::numeric AS review_usd, FALSE AS unsplit FROM lane l
            UNION ALL
            SELECT r.teammate_id, r.day, r.activity, 0, 0, r.review_usd, FALSE FROM review r
            UNION ALL
            SELECT w.teammate_id, w.day, ''::text, 0, 0, 0,
                   (w.app_labels OR (w.priced_other AND NOT EXISTS (
                      SELECT 1 FROM unaccounted_usage uu
                       WHERE uu.teammate_id = w.teammate_id AND uu.day = w.day AND uu.tool = ${CLI}
                         AND uu.surface = ${REVIEW_SURFACE}))) IS TRUE
              FROM w
          ) p
         GROUP BY p.teammate_id, p.day, p.activity
      ),
      cut AS (
        SELECT c.teammate_id, c.day, c.activity, c.cli_usd, c.agent_usd, c.review_usd,
               -- why(invariant): review is read live while the lane may come from the rollup, so after a retag and before the rollup refreshes review can exceed the lane; that day is left unsplit rather than guessed (more than half a cent over; exactly half a cent is rounding). A day with no CLI money has nothing to split, whatever its review says.
               CASE WHEN c.cli_usd = 0 THEN 'none' WHEN c.unsplit THEN 'app'
                    WHEN c.review_usd > c.cli_usd + 0.005 THEN 'stale' ELSE 'split' END AS how
          FROM cell c
         WHERE c.cli_usd <> 0 OR c.agent_usd <> 0
      )
      SELECT ${totalsOnly ? sql`''::text AS teammate_id, ''::text AS day, ''::text AS activity` : sql`c.teammate_id::text AS teammate_id, c.day::text AS day, c.activity`},
             COALESCE(SUM(c.agent_usd), 0)::text AS agent,
             COALESCE(SUM(c.cli_usd) FILTER (WHERE c.how = 'app'), 0)::text AS app_day,
             COALESCE(SUM(c.cli_usd) FILTER (WHERE c.how = 'stale'), 0)::text AS stale,
             COALESCE(SUM(LEAST(c.review_usd, c.cli_usd)) FILTER (WHERE c.how = 'split'), 0)::text AS review,
             COALESCE(SUM(c.cli_usd - LEAST(c.review_usd, c.cli_usd)) FILTER (WHERE c.how = 'split'), 0)::text AS interactive
        FROM cut c${totalsOnly ? sql`` : sql` GROUP BY c.teammate_id, c.day, c.activity`}`),
    readFloor(tx, q.window, q.archivedThrough),
  ])
  const totals = new Map<SurfaceKey, { usd: number; reasons: Map<string, number> }>()
  const personDays: SurfacePersonDay[] = []
  const put = (r: SurfaceCut, surface: SurfaceKey, usd: number, reason?: string) => {
    if (usd === 0) return
    const t = totals.get(surface) ?? { usd: 0, reasons: new Map() }
    t.usd += usd
    if (reason) t.reasons.set(reason, (t.reasons.get(reason) ?? 0) + usd)
    totals.set(surface, t)
    if (!totalsOnly) personDays.push({ teammateId: r.teammate_id, day: r.day, activity: r.activity, surface, usd })
  }
  const keyOf = (r: SurfaceCut) => `${r.teammate_id}|${r.day}|${r.activity}`
  for (const r of [...cuts].sort((a, b) => keyOf(a).localeCompare(keyOf(b)))) {
    put(r, AGENT_SURFACE, num(r.agent))
    put(r, UNSPLIT_KEY, num(r.app_day), UNSPLIT_APP_DAY)
    put(r, UNSPLIT_KEY, num(r.stale), UNSPLIT_STALE)
    put(r, REVIEW_SURFACE as CopilotSurface, num(r.review))
    put(r, INTERACTIVE_SURFACE, num(r.interactive))
  }
  const order: SurfaceKey[] = [INTERACTIVE_SURFACE, REVIEW_SURFACE as CopilotSurface, AGENT_SURFACE, UNSPLIT_KEY]
  const rows: SpendRow[] = order
    .filter((k) => (totals.get(k)?.usd ?? 0) !== 0)
    .map((k) => {
      const t = totals.get(k)!
      const isSplit = k !== UNSPLIT_KEY
      return {
        key: k,
        label: isSplit ? surfaceLabel(k) : 'Not split by surface',
        dims: { surface: isSplit ? k : null },
        usd: t.usd,
        tokens: 0,
        interactions: 0,
        measured: isSplit,
        unpricedTokens: 0,
        unpricedRecords: 0,
        gaps: [...t.reasons].map(([reason, usd]) => ({ reason, usd })).sort((a, b) => a.reason.localeCompare(b.reason)),
        sources: isSplit ? [CAP_KEY[k]] : [CAP_KEY[INTERACTIVE_SURFACE], CAP_KEY[REVIEW_SURFACE as CopilotSurface]],
      }
    })
  return { rows, floor, personDays }
}

export interface SurfaceLine {
  surface: CopilotSurface
  label: string
  cost_usd: string
}

// why(invariant): the priced parts are rounded on their own and interactive takes the remainder of the rounded lane total, so the parts shown add exactly to the total shown.
export function surfaceLinesInCents(cliUsd: number, reviewUsd: number, agentUsd: number): SurfaceLine[] {
  const totalCents = Math.round((cliUsd + agentUsd) * 100)
  // why(invariant): each rounded priced part is capped at what is left of the rounded total, so rounding up twice can never push the parts past the total shown.
  const reviewCents = Math.min(Math.round(reviewUsd * 100), totalCents)
  const agentCents = Math.min(Math.round(agentUsd * 100), totalCents - reviewCents)
  const interactiveCents = totalCents - reviewCents - agentCents
  const lines: Array<[CopilotSurface, number]> = [[INTERACTIVE_SURFACE, interactiveCents], [REVIEW_SURFACE as CopilotSurface, reviewCents], [AGENT_SURFACE, agentCents]]
  return lines.filter(([, c]) => c > 0).map(([surface, c]) => ({ surface, label: surfaceLabel(surface), cost_usd: (c / 100).toFixed(2) }))
}

// why(invariant): one unsplit day leaves the whole split out rather than guessed, so CLI / IDE never carries review or agent money; a project with no review or agent money has nothing to split.
export function surfaceLines(rows: readonly SpendRow[]): SurfaceLine[] | null {
  if (rows.some((r) => r.key === UNSPLIT_KEY)) return null
  const usd = (k: SurfaceKey): number => rows.find((r) => r.key === k)?.usd ?? 0
  const review = usd(REVIEW_SURFACE as CopilotSurface)
  const agent = usd(AGENT_SURFACE)
  if (review <= 0 && agent <= 0) return null
  return surfaceLinesInCents(usd(INTERACTIVE_SURFACE) + review, review, agent)
}

// why(provider): an App-mode day says which surfaces were used and nothing about their money, so the surfaces it names are the only disclosure a person with no priced split has.
export async function spendSurfacesNamed(tx: SpendTx, teammateId: string, window: SpendQuery['window']): Promise<Set<CopilotSurface>> {
  const tools = [...PROVIDER_CAPABILITIES['copilot-code-review'].tools, ...PROVIDER_CAPABILITIES['copilot-coding-agent'].tools]
  const rows = await tx.execute<{ surface: CopilotSurface }>(sql`
    SELECT DISTINCT s AS surface
      FROM v_copilot_surface_daily w, unnest(w.surfaces_used) s
     WHERE w.teammate_id = ${teammateId}::uuid
       AND w.tool = ANY(${sql.param(tools)}::text[])
       AND (w.day::timestamp AT TIME ZONE 'UTC') >= ${window.startIso}::timestamptz
       AND (w.day::timestamp AT TIME ZONE 'UTC') < ${window.endIso}::timestamptz`)
  return new Set([...rows].map((r) => r.surface))
}
