import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { conversationKeysMatchSql } from '../db/conversation-key'
import { laneOwnOnProjectSql } from './ladder'
import { projectLastDaySql } from '../projects/end-date'
import { allocateCents } from '../../shared/usage/allocate-cents'
import { PROVIDER_CAPABILITIES, sourcesOfTool } from '../../shared/usage/provider-capabilities'
import { SURFACE_SPLIT_TOOLS, placementBasisLateral, spendBySurface, type SurfacePersonDay } from './spend'
import { liveOf } from './m365-lane'
import { codexMissingRate } from './codex-pricing'
import { codexLowerBoundUsd } from '../../shared/usage/openai-surface'
import {
  BUDGET_LINES_LIMIT,
  budgetLineHow,
  budgetLineSourceLabel,
  budgetLineSourceOf,
  budgetLineSurfaceLabel,
  budgetLineToolLabel,
  type BudgetLineActivity,
  type BudgetLineBasis,
  type BudgetLineBasisPart,
  type BudgetSpendLine,
} from '../../shared/usage/budget-spend-lines'

type Tx = PostgresJsDatabase<Record<string, unknown>>

// why(invariant): the Claude surfaces that only ever arrive as provider days (v_complete_usage arm 1 leaves them out), so they carry no session.
const PROVIDER_ONLY_TOOLS = [
  'claude-ai', 'claude-cowork', 'claude-office', 'claude-chrome', 'claude-design', 'claude-slack', 'claude-other',
]

export interface BudgetSpendLinesWho {
  window: { startIso: string; endIso: string }
  viewerId: string
  selfOnly: boolean
  peopleGrant: boolean
  inScope: SQL
  // why(invariant): one person's lines, newest first; whose lines the viewer may see is decided as without it, so asking for someone else gives nothing.
  person?: string
}

function budgetRowsSql(projectId: string, bound: SQL, restrict: SQL, win: { startIso: string; endIso: string }): SQL {
  const p = sql`${projectId}::uuid`
  const common = sql`ar.identity_state IS DISTINCT FROM 'provisional'
    AND ar.tool <> ALL(${sql.param(PROVIDER_ONLY_TOOLS)}::text[])
    AND NOT EXISTS (
      SELECT 1 FROM session_quarantine sq
       WHERE sq.teammate_id = ar.teammate_id
         AND sq.conversation_id = COALESCE(ar.claude_session_id, ar.instance_id::text)
         AND sq.resolved_at IS NULL
         AND sq.reason = 'api-uncorroborated')`
  const inWin = sql`(ar.ts_event >= ${win.startIso}::timestamptz AND ar.ts_event < ${win.endIso}::timestamptz)`
  const basisOf = sql`CASE WHEN ar.project_basis IS NULL THEN 'earlier'
                           WHEN ar.project_basis IN ('person-tag', 'repo-claim', 'repo-binding', 'launch') THEN ar.project_basis
                           ELSE 'other' END`
  return sql`
    SELECT ar.teammate_id, ar.claude_session_id, COALESCE(ar.claude_session_id, ar.instance_id::text) AS k,
           ar.tool, ar.ts_event, COALESCE(ar.tokens, 0)::bigint AS tokens, ar.activity,
           ${basisOf} AS basis, ar.cost_usd::numeric AS cost, ${inWin} AS in_win, COALESCE(${codexMissingRate}, FALSE) AS unpriced
      FROM attribution_record ar
     WHERE ar.project_id = ${p} AND ${bound} AND ${restrict} AND ${common}
    UNION ALL
    SELECT ar.teammate_id, ar.claude_session_id, COALESCE(ar.claude_session_id, ar.instance_id::text),
           ar.tool, ar.ts_event, COALESCE(sh.tokens, 0)::bigint, ar.activity,
           'default', sh.cost_usd::numeric, ${inWin}, COALESCE(${codexMissingRate}, FALSE)
      FROM attribution_record ar
     CROSS JOIN LATERAL (
       SELECT ef.shares
         FROM usage_effective ef
        WHERE ef.teammate_id = ar.teammate_id
          AND ef.tool = CASE WHEN EXISTS (SELECT 1 FROM usage_effective own
                                           WHERE own.teammate_id = ar.teammate_id AND own.tool = ar.tool)
                             THEN ar.tool ELSE '*' END
          AND ef.period @> (ar.ts_event AT TIME ZONE 'UTC')::date
        LIMIT 1
     ) e
     CROSS JOIN LATERAL (
       SELECT p.project_id, p.basis,
              CASE WHEN p.rn = 1 THEN ar.cost_usd - (SUM(p.part_usd) OVER () - p.part_usd) ELSE p.part_usd END::numeric(14, 6) AS cost_usd,
              CASE WHEN ar.tokens IS NULL THEN NULL
                   WHEN p.rn = 1 THEN ar.tokens - (SUM(p.part_tokens) OVER () - p.part_tokens)
                   ELSE p.part_tokens END::bigint AS tokens
         FROM (
           SELECT q.*,
                  row_number() OVER (ORDER BY q.pct DESC, q.project_id NULLS LAST, q.basis, q.assignment_id) AS rn,
                  trunc((ar.cost_usd * q.pct / 100)::numeric, 6)::numeric(14, 6) AS part_usd,
                  floor(COALESCE(ar.tokens, 0) * q.pct / 100)::bigint AS part_tokens
             FROM (
               SELECT CASE WHEN x.ended THEN NULL ELSE (s->>'p')::uuid END AS project_id,
                      (s->>'pct')::numeric AS pct,
                      CASE WHEN x.ended THEN 'none' ELSE s->>'b' END AS basis,
                      CASE WHEN s->>'b' = 'assigned' AND NOT x.ended THEN (s->>'src')::uuid END AS assignment_id
                 FROM jsonb_array_elements(e.shares) s
                 LEFT JOIN project pr ON pr.id = (s->>'p')::uuid
                CROSS JOIN LATERAL (
                  SELECT COALESCE((ar.ts_event AT TIME ZONE 'UTC')::date > ${projectLastDaySql(sql`pr.end_date`)}, false) AS ended
                ) x
               UNION ALL
               SELECT NULL::uuid, 100 - t.total, 'none', NULL::uuid
                 FROM (SELECT SUM((s->>'pct')::numeric) AS total FROM jsonb_array_elements(e.shares) s) t
                WHERE t.total < 100
             ) q
         ) p
     ) sh
     WHERE ar.project_id IS NULL
       AND ar.project_basis IS DISTINCT FROM 'person-none'
       AND ar.teammate_id = ANY(ARRAY(
             SELECT ef.teammate_id FROM usage_effective ef
              WHERE ef.shares @> jsonb_build_array(jsonb_build_object('p', ${p}, 'b', 'own-default'))))
       AND sh.project_id = ${p} AND sh.basis = 'own-default'
       AND ${bound} AND ${restrict} AND ${common}`
}

// why(invariant): with usage that had no price the amount is a floor, so it is rounded down; the page then says "at least", or Unknown when nothing is left.
const money = (v: unknown, unpriced = false): string => (unpriced ? codexLowerBoundUsd(Number(v ?? 0)) : Number(v ?? 0)).toFixed(2)
const exactUsd = (v: unknown): string => Number(v ?? 0).toFixed(6)
const amountOf = (stated: unknown, exact: unknown, unpriced: boolean) => {
  const cost_usd = money(unpriced ? exact : stated, unpriced)
  return { cost_usd, exact_usd: exactUsd(exact), unpriced, under_cent: !unpriced && cost_usd === '0.00' && Number(exact ?? 0) > 0 }
}

interface HeadRow extends Record<string, unknown> {
  teammate_id: string
  label: string
  k: string
  session_id: string | null
  tool: string
  first_at: string
  last_at: string
  usd: string
  tokens: string
  unpriced: boolean
  all_usd: string
  all_unpriced: boolean
}

interface SourceRow extends Record<string, unknown> {
  teammate_id: string
  label: string
  tool: string
  prov: string
  basis: BudgetLineBasis
  day: string
  activity: string | null
  usd: string
  tokens: string
  unpriced: boolean
  all_usd: string
  all_unpriced: boolean
}

type SurfaceCells = Map<string, Array<{ s: string; w: number }>>

const surfaceCells = (days: readonly SurfacePersonDay[]): SurfaceCells => {
  const out: SurfaceCells = new Map()
  for (const d of days) {
    if (d.usd <= 0) continue
    const key = `${d.teammateId}|${d.day}|${d.activity}`
    out.set(key, [...(out.get(key) ?? []), { s: d.surface, w: d.usd }])
  }
  for (const parts of out.values()) parts.sort((a, b) => a.s.localeCompare(b.s))
  return out
}

// why(provider): a tool's money is cut only into the surfaces its sources have; a day the module could not split carries the surface 'unsplit', which no source has, so it is one line with no surface.
function partsOf(cells: SurfaceCells, r: { teammate_id: string; tool: string; day: string; activity: string | null }): Array<{ s: string; w: number }> {
  if (!SURFACE_SPLIT_TOOLS.includes(r.tool)) return []
  const own = new Set(sourcesOfTool(r.tool).flatMap((k) => PROVIDER_CAPABILITIES[k].surfaces))
  return (cells.get(`${r.teammate_id}|${r.day}|${r.activity ?? ''}`) ?? []).filter((p) => own.has(p.s))
}

const sumInto = (m: Map<string | null, number>, key: string | null, v: number) => m.set(key, (m.get(key) ?? 0) + v)

export async function fetchBudgetSpendLines(
  tx: Tx,
  projectId: string,
  who: BudgetSpendLinesWho,
  limit: number = BUDGET_LINES_LIMIT,
): Promise<{ lines: BudgetSpendLine[]; more: boolean; listedUsd: number; totalUsd: number; totalUnpriced: boolean }> {
  const win = who.window
  const viewer = who.selfOnly ? 'self' : 'manager'
  const inRange = sql`ar.ts_event >= ${win.startIso}::timestamptz AND ar.ts_event < ${win.endIso}::timestamptz`
  const { person } = who
  const visible = (id: SQL) =>
    who.selfOnly
      ? sql`${id} = ${who.viewerId}::uuid`
      : sql`(${id} = ${who.viewerId}::uuid OR (${who.peopleGrant} AND ${who.inScope}))`
  const allowed = (id: SQL) => (person ? sql`(${id} = ${person}::uuid AND ${visible(id)})` : visible(id))
  const rows = budgetRowsSql(projectId, inRange, person ? sql`ar.teammate_id = ${person}::uuid` : sql`TRUE`, win)
  const heads = [
    ...(await tx.execute<HeadRow>(sql`
      WITH r AS (${rows}),
      g AS (
        SELECT r.teammate_id::text AS teammate_id,
               COALESCE(NULLIF(t.display_name, ''), t.email) AS label,
               r.k, MIN(r.claude_session_id) AS session_id, MIN(r.tool) AS tool,
               to_char(MIN(r.ts_event) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS first_at,
               to_char(MAX(r.ts_event) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS last_at,
               SUM(r.cost) AS usd, SUM(r.tokens) AS tokens, bool_or(r.unpriced) AS unpriced
          FROM r
          JOIN teammate t ON t.id = r.teammate_id
         WHERE NOT COALESCE(t.provisional, FALSE) AND ${allowed(sql`r.teammate_id`)}
         GROUP BY r.teammate_id, 2, r.k
      )
      SELECT g.teammate_id, g.label, g.k, g.session_id, g.tool, g.first_at, g.last_at,
             g.usd::text AS usd, g.tokens::text AS tokens, g.unpriced, bool_or(g.unpriced) OVER () AS all_unpriced,
             -- why(invariant): the window total over the people the viewer may see, listed or not, is the sum of the same groups the list is cut from; read beside the page, it must equal the page's people spend.
             SUM(g.usd) OVER ()::text AS all_usd
        FROM g
       ORDER BY ${person ? sql`g.last_at DESC` : sql`g.usd DESC`}, g.k
       LIMIT ${limit + 1}`)),
  ]
  const sessionsAllUsd = Number(heads[0]?.all_usd ?? 0)

  const LANE = liveOf('v_resolved_usage')
  // why(invariant): the lane carries no surface, so a Copilot day's amount is cut by what the spend module says each surface holds of it, for the same people and rows these lines are read from; a day it cannot split comes back as one line with no surface.
  const surfaceRead = spendBySurface(
    tx,
    {
      scope: {
        projectIds: [projectId],
        sourceDays: true,
        people: allowed(sql`t.id`),
      },
      window: win,
      // why(perf): the lines never disclose the archive floor, so the surface read does not spend a statement on it.
      archivedThrough: Promise.resolve(null),
    },
    { byActivity: true },
  )
  const sourceRead = tx.execute<SourceRow>(sql`
      WITH g AS (
        SELECT u.teammate_id::text AS teammate_id,
               COALESCE(NULLIF(t.display_name, ''), t.email) AS label,
               u.tool, u.usage_provenance AS prov, (u.ts_event AT TIME ZONE 'UTC')::date AS day,
               u.basis AS vbasis, u.activity,
               SUM(u.cost_usd) AS usd, COALESCE(SUM(u.tokens), 0) AS tokens,
               COALESCE(bool_or(u.unpriced_tokens > 0 OR u.unpriced_records > 0), FALSE) AS unpriced
          FROM ${LANE} u
          JOIN teammate t ON t.id = u.teammate_id
         WHERE ${laneOwnOnProjectSql(projectId, sql`u`)}
           AND u.ts_event >= ${win.startIso}::timestamptz AND u.ts_event < ${win.endIso}::timestamptz
           AND u.usage_provenance <> 'otel-emitted'
           AND NOT COALESCE(t.provisional, FALSE) AND ${allowed(sql`u.teammate_id`)}
         GROUP BY u.teammate_id, 2, u.tool, u.usage_provenance, 5, u.basis, u.activity
      ),
      e AS (
        SELECT g.*, x.raw_basis
          FROM g
          ${placementBasisLateral(projectId, { teammate: sql`g.teammate_id::uuid`, tool: sql`g.tool`, day: sql`g.day` })}
      ),
      b AS (
        SELECT e.teammate_id, e.label, e.tool, e.prov, e.day::text AS day, e.activity, e.usd, e.tokens, e.unpriced,
               CASE WHEN e.raw_basis IN ('person-tag', 'repo-claim', 'repo-binding', 'launch', 'default-project') THEN e.raw_basis
                    WHEN e.vbasis = 'own-default' THEN 'default'
                    WHEN e.vbasis = 'before-basis' THEN 'earlier'
                    WHEN e.raw_basis IS NOT NULL THEN 'other'
                    ELSE 'own-tag' END AS basis
          FROM e
      ),
      l AS (
        SELECT b.*, SUM(b.usd) OVER (PARTITION BY b.teammate_id, b.tool, b.prov, b.basis, b.day) AS line_usd,
               SUM(b.usd) OVER () AS all_usd, bool_or(b.unpriced) OVER () AS all_unpriced
          FROM b
      ),
      ranked AS (
        SELECT l.*, l.tool = ANY(${sql.param([...SURFACE_SPLIT_TOOLS])}::text[]) AS splits,
               -- why(invariant): a day of a source that splits by surface is cut into surface lines after this ranking, so it is never cut here; the others are ranked among themselves, since an unsplit line is exactly its day.
               dense_rank() OVER (PARTITION BY l.tool = ANY(${sql.param([...SURFACE_SPLIT_TOOLS])}::text[]) ORDER BY ${person ? sql`l.day DESC` : sql`l.line_usd DESC`}, l.teammate_id, l.tool, l.prov, l.basis, l.day) AS rk
          FROM l
      )
      SELECT teammate_id, label, tool, prov, basis, day, activity, usd::text AS usd, tokens::text AS tokens, unpriced, all_usd::text AS all_usd, all_unpriced
        FROM ranked WHERE splits OR rk <= ${limit + 1}`)
  const [sourceList, surfaceSplit] = await Promise.all([sourceRead, surfaceRead])
  const sourceRows = [...sourceList]
  const surfaceParts = surfaceCells(surfaceSplit.personDays)
  const sourceAllUsd = Number(sourceRows[0]?.all_usd ?? 0)

  const sessionHeads = heads.slice(0, limit)
  const people = [...new Set(sessionHeads.map((h) => h.teammate_id))]
  const keys = [...new Set(sessionHeads.map((h) => h.k))]
  const detail =
    sessionHeads.length === 0
      ? []
      : [
          ...(await tx.execute<{ teammate_id: string; k: string; activity: string | null; basis: BudgetLineBasis; in_win: boolean; usd: string; unpriced: boolean }>(sql`
            WITH r AS (${budgetRowsSql(
              projectId,
              sql`TRUE`,
              // why(perf): a session's lifetime reaches back no further than retention, so the read prunes to those partitions instead of every month a device ever emitted
              sql`ar.teammate_id = ANY(${sql.param(people)}::uuid[]) AND ${conversationKeysMatchSql(keys)} AND ar.ts_event >= (${win.endIso}::timestamptz - interval '13 months')`,
              win,
            )})
            SELECT r.teammate_id::text AS teammate_id, r.k, r.activity, r.basis, r.in_win, SUM(r.cost)::text AS usd, bool_or(r.unpriced) AS unpriced
              FROM r
             GROUP BY r.teammate_id, r.k, r.activity, r.basis, r.in_win`)),
        ]
  const by = new Map<string, typeof detail>()
  for (const d of detail) {
    const id = `${d.teammate_id}|${d.k}`
    by.set(id, [...(by.get(id) ?? []), d])
  }

  const finish = (
    base: Omit<BudgetSpendLine, 'activities' | 'bases' | 'how' | 'teammate_id' | 'display_name' | 'surface_label' | 'tool_label' | 'source_label'>,
    acts: Map<string | null, number>,
    actsUnpriced: ReadonlySet<string | null>,
    bases: Map<string | null, number>,
    teammateId: string,
    name: string,
  ): BudgetSpendLine => {
    // why(invariant): in a line rounded down its parts are rounded down too, so no part states more than the line.
    const activities: BudgetLineActivity[] = [...acts]
      .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
      .map(([activity, v]) => ({ activity, cost_usd: money(v, base.unpriced), exact_usd: exactUsd(v), unpriced: actsUnpriced.has(activity) }))
    const basisParts: BudgetLineBasisPart[] = [...bases]
      .sort((a, b) => b[1] - a[1])
      .map(([basis, v]) => ({ basis: basis as BudgetLineBasis, cost_usd: money(v) }))
    const surface_label = budgetLineSurfaceLabel(base.surface)
    const line: BudgetSpendLine = {
      ...base,
      tool_label: budgetLineToolLabel(base.tool),
      source_label: budgetLineSourceLabel(base.source),
      surface_label,
      activities,
      bases: basisParts,
      how: budgetLineHow(
        { kind: base.kind, tool: base.tool, surface_label, basis: basisParts[0]?.basis ?? 'other', source: base.source, mixed: basisParts.length > 1 },
        viewer,
        name,
      ),
    }
    return who.selfOnly ? line : { ...line, teammate_id: teammateId, display_name: name }
  }

  const lines: BudgetSpendLine[] = sessionHeads.map((h) => {
    const acts = new Map<string | null, number>()
    const bases = new Map<string | null, number>()
    const actsUnpriced = new Set<string | null>()
    let lifetime = 0
    let lifetimeUnpriced = false
    for (const d of by.get(`${h.teammate_id}|${h.k}`) ?? []) {
      const v = Number(d.usd)
      lifetime += v
      if (d.unpriced) lifetimeUnpriced = true
      if (!d.in_win) continue
      if (d.unpriced) actsUnpriced.add(d.activity === '' ? null : d.activity)
      sumInto(acts, d.activity === '' ? null : d.activity, v)
      sumInto(bases, d.basis, v)
    }
    return finish(
      {
        kind: 'session', session_id: h.session_id, key: h.k, tool: h.tool, source: 'session-telemetry',
        first_at: h.first_at, last_at: h.last_at, day: null, surface: null,
        ...amountOf(h.usd, h.usd, h.unpriced),
        tokens: Number(h.tokens), lifetime_cost_usd: money(lifetime, lifetimeUnpriced), lifetime_unpriced: lifetimeUnpriced,
      },
      acts, actsUnpriced, bases, h.teammate_id, h.label,
    )
  })

  // why(invariant): a Copilot day is one line per surface; amounts stay unrounded until every group of the day is in its line, then the day's cents are cut across its surface lines, so the lines add to the day exactly.
  type Src = { head: SourceRow; surface: string | null; usd: number; raw: number; tokens: number; unpriced: boolean; acts: Map<string | null, number>; actsUnpriced: Set<string | null>; bases: Map<string | null, number> }
  const sourceLines = new Map<string, Src>()
  const dayTotal = new Map<string, number>()
  const dayLines = new Map<string, string[]>()
  for (const r of sourceRows) {
    const total = Number(r.usd)
    const parts = partsOf(surfaceParts, r)
    const weight = parts.reduce((n, p) => n + p.w, 0)
    const cut: Array<{ surface: string | null; usd: number; tokens: number }> =
      parts.length === 0
        ? [{ surface: null, usd: total, tokens: Number(r.tokens) }]
        : parts.map((p, i) => ({ surface: p.s, usd: (total * p.w) / weight, tokens: i === 0 ? Number(r.tokens) : 0 }))
    const dayKey = [r.teammate_id, r.tool, r.prov, r.basis, r.day].join('|')
    dayTotal.set(dayKey, (dayTotal.get(dayKey) ?? 0) + total)
    for (const c of cut) {
      const key = `${dayKey}|${c.surface ?? ''}`
      const cur = sourceLines.get(key) ?? { head: r, surface: c.surface, usd: 0, raw: 0, tokens: 0, unpriced: false, acts: new Map(), actsUnpriced: new Set(), bases: new Map() }
      if (!sourceLines.has(key)) dayLines.set(dayKey, [...(dayLines.get(dayKey) ?? []), key])
      cur.usd += c.usd
      cur.raw += c.usd
      if (r.unpriced) {
        cur.unpriced = true
        cur.actsUnpriced.add(r.activity === '' ? null : r.activity)
      }
      cur.tokens += c.tokens
      sumInto(cur.acts, r.activity === '' ? null : r.activity, c.usd)
      sumInto(cur.bases, r.basis, c.usd)
      sourceLines.set(key, cur)
    }
  }
  for (const [dayKey, keys] of dayLines) {
    const cents = allocateCents(keys.map((k) => sourceLines.get(k)!.usd), dayTotal.get(dayKey))
    keys.forEach((k, i) => (sourceLines.get(k)!.usd = cents[i]!))
  }
  for (const [key, s] of sourceLines) {
    lines.push(
      finish(
        {
          kind: 'source-day', session_id: null, key, tool: s.head.tool, source: budgetLineSourceOf(s.head.prov),
          first_at: null, last_at: null, day: s.head.day, surface: s.surface,
          // why(invariant): the cent cut rounds to the nearest cent, so a floor is taken from the amount before it.
          ...amountOf(s.usd, s.raw, s.unpriced),
          tokens: s.tokens, lifetime_cost_usd: money(s.unpriced ? s.raw : s.usd, s.unpriced), lifetime_unpriced: s.unpriced,
        },
        s.acts, s.actsUnpriced, s.bases, s.head.teammate_id, s.head.label,
      ),
    )
  }

  const byCost = (a: BudgetSpendLine, b: BudgetSpendLine) => Number(b.exact_usd) - Number(a.exact_usd) || a.key.localeCompare(b.key)
  const dayOf = (l: BudgetSpendLine): string => (l.last_at ?? l.day ?? '').slice(0, 10)
  const byNewest = (a: BudgetSpendLine, b: BudgetSpendLine) =>
    dayOf(b).localeCompare(dayOf(a)) || (b.last_at ?? '').localeCompare(a.last_at ?? '') || byCost(a, b)
  lines.sort(person ? byNewest : byCost)
  const more = heads.length > limit || lines.length > limit
  const listed = lines.slice(0, limit)
  const listedExact = listed.reduce((a, l) => a + Number(l.exact_usd), 0)
  const total = sessionsAllUsd + sourceAllUsd
  const totalUnpriced = Boolean(heads[0]?.all_unpriced || sourceRows[0]?.all_unpriced)
  return {
    lines: listed,
    more,
    // why(invariant): from the exact amounts, like the total, so the two agree when every line is listed.
    listedUsd: listed.some((l) => l.unpriced) ? codexLowerBoundUsd(listedExact) : listedExact,
    totalUsd: totalUnpriced ? codexLowerBoundUsd(total) : total,
    totalUnpriced,
  }
}
