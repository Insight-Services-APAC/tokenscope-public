import { sql, type SQL } from 'drizzle-orm'
import { activeProjectPredicate } from '../../db/project-predicates'
import { modelDriverKey, modelDriverLabel } from '../../../shared/reports/model-attribution'
import { AI_TOOL_LABEL, aiToolClassOf, type AiToolClass } from '../../../shared/usage/me-ai-budget'
import { PROVIDER_CAPABILITIES } from '../../../shared/usage/provider-capabilities'
import { shiftUtcDay } from '../../../shared/reports/clock'
import type { CubeCell, CubeKey, CubeProject, SpendCube } from '../../../shared/schemas/my-month'
import { activityKey, activityLabel } from '../activity-key'
import { m365CreditsSql, m365UnpricedCreditsSql } from '../m365-lane'
import { reviewRowsSql } from './activity'
import { readFloor, readGroups, type RawGroup, type SpendTx } from './core'
import type { FloorDisclosure, SpendQuery } from './types'

const REVIEW = PROVIDER_CAPABILITIES['copilot-code-review']
const UNPRICED_CREDITS = m365UnpricedCreditsSql(sql`(u.ts_event AT TIME ZONE 'UTC')::date`)
const DAY = sql`(u.ts_event AT TIME ZONE 'UTC')::date::text`
const MONTH = sql`to_char(u.ts_event AT TIME ZONE 'UTC', 'YYYY-MM')`

// why(rbac): who a project's cube may name. Assigned usage is never named per person, whoever asks.
export interface CubeNames {
  everyone: boolean
  viewer: string | null
}

export interface CubeOptions {
  axis: SpendCube['axis']
  // why(invariant): only a project's cube has a person dimension; leave it out and nobody is named.
  names?: CubeNames
  from?: string
}

export interface CubeRead {
  cube: SpendCube
  floor: FloorDisclosure
  // why(invariant): what a reader needs to say "at least" about a part: positions in cube.kinds (-1 for none) holding usage with no price, and whether any tokens or records had none (Microsoft credits are told apart by unpriced_tools).
  unpricedKinds: ReadonlySet<number>
  leftOutPrice: boolean
  unpricedPoints: ReadonlySet<number>
  // why(perf): the rows before opts.from, read in the cube's own statement and added up apart, so nothing of them is in the cube.
  before: { usd: number; unpriced: boolean }
}

export function cubePoints(axis: SpendCube['axis'], startIso: string, endIso: string): string[] {
  const out: string[] = []
  const last = new Date(Date.parse(endIso) - 1).toISOString().slice(0, 10)
  for (let day = startIso.slice(0, 10); day <= last; day = shiftUtcDay(day, 1)) {
    const point = axis === 'day' ? day : day.slice(0, 7)
    if (out.at(-1) !== point) out.push(point)
  }
  return out
}

const namedSql = (names: CubeNames | undefined, teammate: SQL, assigned: SQL): SQL => {
  if (!names || (!names.everyone && !names.viewer)) return sql`NULL::text`
  const who = names.everyone ? sql`TRUE` : sql`${teammate} = ${names.viewer}::uuid`
  return sql`(CASE WHEN NOT (${assigned}) AND ${who} THEN ${teammate}::text END)`
}

interface ReviewMove {
  x: string
  project: string | null
  person: string | null
  usd: number
}

interface Cell {
  x: string
  project: string | null
  tool: AiToolClass
  model: string
  kind: string | null
  person: string | null
  usd: number
  unpriced: boolean
}

const at = (x: string, project: string | null, person: string | null): string => `${x}|${project ?? ''}|${person ?? ''}`

// why(invariant): only money moves to the default activity, per day (or month), project and person, and never more than their unlabelled usage of that tool holds, so the default changes a cell's kind and never a total.
function moveReview(raw: readonly RawGroup[], cells: Cell[], moves: readonly ReviewMove[]): void {
  const dflt = REVIEW.defaultActivity
  if (!dflt || moves.length === 0) return
  const tool = REVIEW.tools[0]!
  const open = new Map<string, Cell[]>()
  raw.forEach((g, i) => {
    if (g.dims.tool !== tool || g.dims.activity !== null) return
    const c = cells[i]!
    const key = at(c.x, c.project, c.person)
    open.set(key, [...(open.get(key) ?? []), c])
  })
  const review = new Map<string, number>()
  for (const m of moves) review.set(at(m.x, m.project, m.person), (review.get(at(m.x, m.project, m.person)) ?? 0) + m.usd)
  for (const [key, usd] of review) {
    const mine = open.get(key) ?? []
    const none = mine.reduce((a, c) => a + c.usd, 0)
    const moved = Math.min(usd, none)
    if (!(moved > 0)) continue
    for (const c of mine) {
      const part = (c.usd * moved) / none
      c.usd -= part
      cells.push({ ...c, kind: dflt, usd: part, unpriced: false })
    }
  }
}

interface Label extends Record<string, unknown> {
  t: 'project' | 'person' | 'kind'
  k: string
  code: string | null
  label: string
  ended: boolean
}

async function readLabels(tx: SpendTx, ids: { projects: string[]; people: string[]; kinds: string[] }, nowIso: string | undefined): Promise<Label[]> {
  if (ids.projects.length + ids.people.length + ids.kinds.length === 0) return []
  const rows = await tx.execute<Label>(sql`
    SELECT 'project' AS t, p.id::text AS k, p.code, COALESCE(p.display_name, p.code) AS label, NOT ${activeProjectPredicate('p', nowIso)} AS ended
      FROM project p WHERE p.id = ANY(${sql.param(ids.projects)}::uuid[])
    UNION ALL
    SELECT 'person', tm.id::text, NULL, COALESCE(tm.display_name, tm.email), FALSE
      FROM teammate tm WHERE tm.id = ANY(${sql.param(ids.people)}::uuid[])
    UNION ALL
    SELECT 'kind', n.k, NULL, ${activityLabel(sql`n.k`)}, FALSE
      FROM unnest(${sql.param(ids.kinds)}::text[]) AS n(k)`)
  return [...rows]
}

// why(invariant): the lists are ordered by money, largest first, then by label, so a reader can take the top of one without adding it up again.
function indexed<T extends CubeKey>(items: T[], totals: ReadonlyMap<string, number>, id: (item: T) => string): { list: T[]; of: ReadonlyMap<string, number> } {
  const sorted = [...items].sort((a, b) => (totals.get(id(b)) ?? 0) - (totals.get(id(a)) ?? 0) || a.label.localeCompare(b.label))
  return { list: sorted, of: new Map(sorted.map((item, i) => [id(item), i])) }
}

const micro = (usd: number): number => Math.round(usd * 1e6) / 1e6

// why(perf): one statement grouped by day or month, project, tool, model, kind of work and (on a project) person answers every breakdown of a page; a second names what it found.
export async function spendCube(tx: SpendTx, q: SpendQuery, opts: CubeOptions): Promise<CubeRead> {
  if (q.scope.clamp || (q.scope.projectIds && q.scope.projectIds.length !== 1)) throw new Error('spendCube reads a person or one project')
  const names = q.scope.projectIds ? opts.names : undefined
  const point = opts.axis === 'day' ? DAY : MONTH
  const reviewPoint = opts.axis === 'day' ? sql`r.day::text` : sql`to_char(r.day, 'YYYY-MM')`
  const moves = sql`CASE WHEN row_number() OVER () = 1 THEN (
      SELECT json_agg(m) FROM (
        SELECT ${reviewPoint} AS x, r.project_id::text AS project,
               ${namedSql(names, sql`r.teammate_id`, sql`r.assigned`)} AS person, SUM(r.usd) AS usd
          FROM (${reviewRowsSql(q)}) r
         GROUP BY 1, 2, 3) m) END`
  const [read, floor] = await Promise.all([
    readGroups(
      tx,
      q,
      {
        x: point,
        project: sql`u.project_id::text`,
        tool: sql`u.tool`,
        activity: activityKey(sql`u.activity`),
        person: namedSql(names, sql`u.teammate_id`, sql`u.basis = 'assigned'`),
      },
      'model',
      sql`TRUE`,
      {},
      REVIEW.defaultActivity ? { moves } : {},
      null,
      { credits: m365CreditsSql(), unpriced_credits: UNPRICED_CREDITS },
    ),
    readFloor(tx, q.window, q.archivedThrough),
  ])

  const from = opts.from ?? q.window.startIso.slice(0, 10)
  const startsAt = opts.axis === 'day' ? from : from.slice(0, 7)
  const lacksPriceOf = (g: RawGroup): boolean => g.unpriced > 0 || g.unpricedRecords > 0 || Number(g.agg.unpriced_credits ?? 0) > 0
  const prior = read.filter((g) => g.dims.x! < startsAt)
  const raw = read.filter((g) => g.dims.x! >= startsAt)
  const before = { usd: prior.reduce((a, g) => a + g.usd, 0), unpriced: prior.some(lacksPriceOf) }

  const models = new Map<string, string>()
  const tools = new Set<AiToolClass>()
  const unpriced = new Set<AiToolClass>()
  const cells: Cell[] = raw.map((g) => {
    const tool = aiToolClassOf(g.dims.tool!)
    const model = modelDriverKey(g.model, g.provenance, g.reason)
    models.set(model, g.modelLabel ?? modelDriverLabel(g.model, g.provenance, g.reason))
    tools.add(tool)
    const lacksPrice = lacksPriceOf(g)
    if (lacksPrice) unpriced.add(tool)
    return { x: g.dims.x!, project: g.dims.project ?? null, tool, model, kind: g.dims.activity ?? null, person: g.dims.person ?? null, usd: g.usd, unpriced: lacksPrice }
  })
  const carried = read.map((g) => g.outer.moves).find((m) => m)
  moveReview(raw, cells, carried ? (JSON.parse(carried) as ReviewMove[]).map((m) => ({ ...m, usd: Number(m.usd) })) : [])

  const merged = new Map<string, Cell>()
  for (const c of cells) {
    const key = [c.x, c.project, c.tool, c.model, c.kind, c.person].join('\u0000')
    const same = merged.get(key)
    if (same) {
      same.usd += c.usd
      same.unpriced ||= c.unpriced
    } else merged.set(key, { ...c })
  }
  const all = [...merged.values()]

  const total = (of: (c: Cell) => string | null): Map<string, number> => {
    const out = new Map<string, number>()
    for (const c of all) {
      const key = of(c)
      if (key !== null) out.set(key, (out.get(key) ?? 0) + c.usd)
    }
    return out
  }
  const projectTotals = total((c) => c.project)
  const kindTotals = total((c) => c.kind)
  const personTotals = total((c) => c.person)
  const labels = await readLabels(
    tx,
    { projects: [...projectTotals.keys()], people: [...personTotals.keys()], kinds: [...kindTotals.keys()] },
    q.clock?.now,
  )
  const labelled = (t: Label['t']) => new Map(labels.filter((l) => l.t === t).map((l) => [l.k, l]))
  const projectLabels = labelled('project')
  const personLabels = labelled('person')
  const kindLabels = labelled('kind')

  const projectIds = [...projectTotals.keys()].filter((id) => projectLabels.has(id))
  const projects = indexed(
    projectIds.map((id): CubeProject & { id: string } => {
      const l = projectLabels.get(id)!
      return { id, key: l.code!, label: l.label, ...(l.ended ? { ended: true as const } : {}) }
    }),
    projectTotals,
    (p) => p.id,
  )
  const toolList = indexed([...tools].map((key) => ({ key, label: AI_TOOL_LABEL[key] })), total((c) => c.tool), (t) => t.key)
  const modelList = indexed([...models].map(([key, label]) => ({ key, label })), total((c) => c.model), (m) => m.key)
  const kindList = indexed([...kindTotals.keys()].map((key) => ({ key, label: kindLabels.get(key)?.label ?? key })), kindTotals, (k) => k.key)
  const peopleList = indexed(
    [...personTotals.keys()].map((key) => ({ key, label: personLabels.get(key)?.label ?? key })),
    personTotals,
    (p) => p.key,
  )

  const points = cubePoints(opts.axis, `${from}T00:00:00.000Z`, q.window.endIso)
  const axisOf = new Map(points.map((p, i) => [p, i]))
  const today = q.clock ? (opts.axis === 'day' ? q.clock.today : q.clock.today.slice(0, 7)) : null
  const wire: CubeCell[] = []
  const unpricedAt = new Set<CubeCell>()
  for (const c of all) {
    const usd = micro(c.usd)
    if (usd === 0 && !c.unpriced) continue
    const cell: CubeCell = [
      axisOf.get(c.x)!,
      c.project === null ? -1 : (projects.of.get(c.project) ?? -1),
      toolList.of.get(c.tool)!,
      modelList.of.get(c.model)!,
      c.kind === null ? -1 : kindList.of.get(c.kind)!,
      c.person === null ? -1 : peopleList.of.get(c.person)!,
      usd,
    ]
    wire.push(cell)
    if (c.unpriced) unpricedAt.add(cell)
  }
  const unpricedKinds = new Set(all.filter((c) => c.unpriced).map((c) => (c.kind === null ? -1 : kindList.of.get(c.kind)!)))
  wire.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3] || a[4] - b[4] || a[5] - b[5])

  return {
    floor,
    before,
    unpricedPoints: new Set(wire.filter((c) => unpricedAt.has(c)).map((c) => c[0])),
    unpricedKinds,
    leftOutPrice: raw.some((g) => g.unpriced > 0 || g.unpricedRecords > 0),
    cube: {
      axis: opts.axis,
      points,
      partial: today !== null && axisOf.has(today) ? today : null,
      projects: projects.list.map(({ id: _id, ...p }) => p),
      tools: toolList.list,
      models: modelList.list,
      kinds: kindList.list,
      people: peopleList.list,
      cells: wire,
      unpriced_tools: [...unpriced].map((t) => toolList.of.get(t)!).sort((a, b) => a - b),
    },
  }
}
