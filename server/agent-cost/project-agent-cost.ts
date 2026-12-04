import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { AgentCostIncomplete, AgentKind, ProjectAgentSection } from '../../shared/agent-cost/types'

type Exec = Pick<PostgresJsDatabase<Record<string, unknown>>, 'execute'>

export interface ProjectAgentCostResult {
  days: { day: string; agentId: string; costUsd: number | null }[]
  agents: { id: string; kind: AgentKind; name: string; foundryResource: string | null }[]
  deliveredThrough: string | null
  firstTaggedDay: string | null
  incomplete: AgentCostIncomplete[]
  stillFillingDays: string[]
}

// why(provider): a day is delivered only once an export run starts 24 h after it ends and exports run daily, so the two newest settled days are still filling, not late.
export const AGENT_COST_LAG_DAYS = 2

const DAY_MS = 86_400_000
const dayNo = (d: string): number => Math.floor(Date.parse(`${d}T00:00:00Z`) / DAY_MS)
const dayStr = (n: number): string => new Date(n * DAY_MS).toISOString().slice(0, 10)

type LinkRow = {
  agent_id: string
  kind: AgentKind
  name: string
  foundry_resource: string | null
  a: string
  b: string
  delivered_through: string | null
  first_tagged_day: string | null
}

// why(invariant): one definition of "incomplete" for the project page, the summary, the header and the alert worker, so none of them can disagree.
export function agentIncompleteOf(a: {
  agents: { name: string; kind: AgentKind }[]
  foundrySpans: { a: string; b: string }[]
  deliveredThrough: string | null
  firstTaggedDay: string | null
  noUsdDays: number
  settledThrough: string
}): AgentCostIncomplete[] {
  const incomplete: AgentCostIncomplete[] = []
  const manual = a.agents.filter((x) => x.kind !== 'foundry')
  if (manual.length > 0) incomplete.push({ reason: 'manual-agent', detail: { agents: manual.map((x) => ({ name: x.name, kind: x.kind })) } })

  // why(invariant): a link counts from its first undelivered day, never before the first tagged day; with none, the link's own start bounds it.
  const ranges: [number, number][] = []
  for (const l of a.foundrySpans) {
    const lo = Math.max(dayNo(l.a), a.deliveredThrough ? dayNo(a.deliveredThrough) + 1 : -Infinity, a.firstTaggedDay ? dayNo(a.firstTaggedDay) : -Infinity)
    const hi = Math.min(dayNo(l.b), dayNo(a.settledThrough) - AGENT_COST_LAG_DAYS)
    if (lo <= hi) ranges.push([lo, hi])
  }
  if (ranges.length > 0) {
    ranges.sort((x, y) => x[0] - y[0])
    const merged: [number, number][] = []
    for (const r of ranges) {
      const last = merged[merged.length - 1]
      if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1])
      else merged.push([r[0], r[1]])
    }
    const days = merged.reduce((n, [x, y]) => n + (y - x + 1), 0)
    incomplete.push({ reason: 'not-delivered', detail: { days, fromDay: dayStr(merged[0]![0]), toDay: dayStr(merged[merged.length - 1]![1]) } })
  }
  if (a.noUsdDays > 0) incomplete.push({ reason: 'not-usd', detail: { days: a.noUsdDays } })
  return incomplete
}

// why(provider): days in (settledThrough - lag, settledThrough] that are not delivered yet are still filling; they are drawn partial and never make the project incomplete.
export function agentStillFillingDays(a: {
  foundrySpans: { a: string; b: string }[]
  deliveredThrough: string | null
  firstTaggedDay: string | null
  settledThrough: string
}): string[] {
  const out = new Set<number>()
  const settled = dayNo(a.settledThrough)
  for (const l of a.foundrySpans) {
    const lo = Math.max(dayNo(l.a), settled - AGENT_COST_LAG_DAYS + 1, a.deliveredThrough ? dayNo(a.deliveredThrough) + 1 : -Infinity, a.firstTaggedDay ? dayNo(a.firstTaggedDay) : -Infinity)
    for (let d = lo; d <= Math.min(dayNo(l.b), settled); d++) out.add(d)
  }
  return [...out].sort((x, y) => x - y).map(dayStr)
}

// why(invariant): the outlook's rule for the agents' still-filling days, mirrored here (server/projects/outlook.ts buildOutlook and agentPace; a unit test pins the two together): the agents' pace is the mean of their delivered days (up to 14, ending at the earlier of the last delivered day and the last settled day, never before the first tagged day or the frame start), and each still-filling day in the frame is estimated at that pace, less what it already has. Used so no other projection reads a half-delivered day as a slow one.
export const AGENT_PACE_DAYS = 14

export function agentFillingEstimateUsd(a: {
  daily: ReadonlyMap<string, number>
  stillFilling: readonly string[]
  deliveredThrough: string | null
  firstTaggedDay: string | null
  frameFrom: string
  frameThrough: string
  settledDay: string
}): number {
  if (!a.deliveredThrough || a.stillFilling.length === 0) return 0
  const end = a.deliveredThrough < a.settledDay ? a.deliveredThrough : a.settledDay
  const start = a.firstTaggedDay && a.firstTaggedDay > a.frameFrom ? a.firstTaggedDay : a.frameFrom
  const n = Math.min(AGENT_PACE_DAYS, dayNo(end) - dayNo(start) + 1)
  if (n < 1) return 0
  let sum = 0
  for (let k = 0; k < n; k++) sum += a.daily.get(dayStr(dayNo(end) - k)) ?? 0
  const rate = sum / n
  let estimate = 0
  for (const d of a.stillFilling) if (d >= a.frameFrom && d <= a.frameThrough) estimate += Math.max(0, rate - (a.daily.get(d) ?? 0))
  return estimate
}

type DayRow = { day: string; agent_id: string; cost_usd: string | null }

// why(invariant): the single-project read and the batched feed read share this one core over already-loaded rows, so a project's result is the same whichever door read it.
export function shapeProjectAgentCost(links: readonly LinkRow[], dayRows: readonly DayRow[], settledThrough: string): ProjectAgentCostResult {
  const first = links[0]
  const deliveredThrough = first?.delivered_through ?? null
  const firstTaggedDay = first?.first_tagged_day ?? null
  const out: ProjectAgentCostResult = { days: [], agents: [], deliveredThrough, firstTaggedDay, incomplete: [], stillFillingDays: [] }
  if (!first) return out

  const seen = new Set<string>()
  for (const l of links) {
    if (seen.has(l.agent_id)) continue
    seen.add(l.agent_id)
    out.agents.push({ id: l.agent_id, kind: l.kind, name: l.name, foundryResource: l.foundry_resource })
  }

  out.days = dayRows.map((r) => ({ day: r.day, agentId: r.agent_id, costUsd: r.cost_usd === null ? null : Number(r.cost_usd) }))

  const noUsd = new Set(out.days.filter((d) => d.costUsd === null).map((d) => d.day))
  const foundrySpans = links.filter((l) => l.kind === 'foundry').map((l) => ({ a: l.a, b: l.b }))
  out.incomplete = agentIncompleteOf({ agents: out.agents, foundrySpans, deliveredThrough, firstTaggedDay, noUsdDays: noUsd.size, settledThrough })
  out.stillFillingDays = agentStillFillingDays({ foundrySpans, deliveredThrough, firstTaggedDay, settledThrough })
  return out
}

// why(invariant): cost rows are read to toDay (the cutoff agentCheckWindow gives, which can fall before fromDay and then reads nothing), but which agents are linked is read through linksThrough (the day asked about), so an agent linked today with no figure yet still marks the total incomplete.
// why(invariant): the caller runs this only when the source is on (requireAgentCostOn, or agentCostOn in a read path), so an off install never queries; with no linked agent it returns after one statement.
export async function fetchProjectAgentCost(
  tx: Exec,
  projectId: string,
  fromDay: string,
  toDay: string,
  settledThrough: string = toDay,
  linksThrough: string = toDay,
): Promise<ProjectAgentCostResult> {
  const links = [
    ...(await tx.execute<LinkRow>(sql`
      SELECT l.agent_id, ag.kind, ag.name, ag.foundry_resource,
             greatest(l.from_day, ${fromDay}::date)::text AS a,
             least(coalesce(l.to_day, ${linksThrough}::date), ${linksThrough}::date)::text AS b,
             s.delivered_through::text AS delivered_through,
             s.first_tagged_day::text AS first_tagged_day
        FROM agent_project_link l
        JOIN agent ag ON ag.id = l.agent_id
        LEFT JOIN agent_cost_read_status s ON s.id = 1
       WHERE l.project_id = ${projectId}::uuid
         AND l.from_day <= ${linksThrough}::date
         AND coalesce(l.to_day, ${linksThrough}::date) >= ${fromDay}::date
       ORDER BY ag.name, l.agent_id
    `)),
  ]
  if (links.length === 0) return shapeProjectAgentCost(links, [], settledThrough)

  const dayRows = [
    ...(await tx.execute<DayRow>(sql`
      SELECT c.day::text AS day, c.agent_id, c.cost_usd::text AS cost_usd
        FROM agent_project_link l
        JOIN agent_cost_day c ON c.agent_id = l.agent_id
         AND c.day BETWEEN greatest(l.from_day, ${fromDay}::date) AND least(coalesce(l.to_day, ${toDay}::date), ${toDay}::date)
       WHERE l.project_id = ${projectId}::uuid
       ORDER BY c.day, c.agent_id
    `)),
  ]
  return shapeProjectAgentCost(links, dayRows, settledThrough)
}

// why(perf): the feed reads a whole page of projects in two statements however many are linked, then runs the same core per project over its own rows, so each project's result equals the single-project read.
export async function fetchProjectAgentCostBatch(
  tx: Exec,
  projectIds: readonly string[],
  fromDay: string,
  toDay: string,
  settledThrough: string,
  linksThrough: string,
): Promise<Map<string, ProjectAgentCostResult>> {
  const out = new Map<string, ProjectAgentCostResult>()
  if (projectIds.length === 0) return out
  const ids = sql.param([...projectIds])
  const links = [
    ...(await tx.execute<LinkRow & { project_id: string }>(sql`
      SELECT l.project_id::text AS project_id, l.agent_id, ag.kind, ag.name, ag.foundry_resource,
             greatest(l.from_day, ${fromDay}::date)::text AS a,
             least(coalesce(l.to_day, ${linksThrough}::date), ${linksThrough}::date)::text AS b,
             s.delivered_through::text AS delivered_through,
             s.first_tagged_day::text AS first_tagged_day
        FROM agent_project_link l
        JOIN agent ag ON ag.id = l.agent_id
        LEFT JOIN agent_cost_read_status s ON s.id = 1
       WHERE l.project_id = ANY(${ids}::uuid[])
         AND l.from_day <= ${linksThrough}::date
         AND coalesce(l.to_day, ${linksThrough}::date) >= ${fromDay}::date
       ORDER BY l.project_id, ag.name, l.agent_id
    `)),
  ]
  if (links.length === 0) return out
  const dayRows = [
    ...(await tx.execute<DayRow & { project_id: string }>(sql`
      SELECT l.project_id::text AS project_id, c.day::text AS day, c.agent_id, c.cost_usd::text AS cost_usd
        FROM agent_project_link l
        JOIN agent_cost_day c ON c.agent_id = l.agent_id
         AND c.day BETWEEN greatest(l.from_day, ${fromDay}::date) AND least(coalesce(l.to_day, ${toDay}::date), ${toDay}::date)
       WHERE l.project_id = ANY(${ids}::uuid[])
       ORDER BY l.project_id, c.day, c.agent_id
    `)),
  ]
  const linksBy = new Map<string, (LinkRow & { project_id: string })[]>()
  for (const l of links) linksBy.set(l.project_id, [...(linksBy.get(l.project_id) ?? []), l])
  const daysBy = new Map<string, (DayRow & { project_id: string })[]>()
  for (const d of dayRows) daysBy.set(d.project_id, [...(daysBy.get(d.project_id) ?? []), d])
  for (const [id, ls] of linksBy) out.set(id, shapeProjectAgentCost(ls, daysBy.get(id) ?? [], settledThrough))
  return out
}

export function toProjectAgentSection(r: ProjectAgentCostResult): ProjectAgentSection {
  const perAgent = new Map<string, number>()
  const perDay = new Map<string, number>()
  for (const d of r.days) {
    if (d.costUsd === null) continue
    perAgent.set(d.agentId, (perAgent.get(d.agentId) ?? 0) + d.costUsd)
    perDay.set(d.day, (perDay.get(d.day) ?? 0) + d.costUsd)
  }
  return {
    agents: r.agents.map((a) => ({
      ...a,
      runUsd: a.kind === 'foundry' ? (perAgent.get(a.id) ?? 0) : null,
      noPerAgentFigure: a.kind !== 'foundry',
    })),
    days: [...perDay].map(([day, costUsd]) => ({ day, costUsd })).sort((x, y) => (x.day < y.day ? -1 : 1)),
    deliveredThrough: r.deliveredThrough,
    firstTaggedDay: r.firstTaggedDay,
    incomplete: r.incomplete,
  }
}
