import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { AgentCostIncomplete, AgentKind } from '../../shared/agent-cost/types'
import { agentIncompleteOf, agentStillFillingDays } from './project-agent-cost'
import { agentCostOn } from './config'

type Exec = Pick<PostgresJsDatabase<Record<string, unknown>>, 'execute'>

export interface ProjectAgentTotals {
  costUsd: number
  agentCount: number
  daily: Map<string, number>
  incomplete: AgentCostIncomplete[]
  stillFillingDays: string[]
  deliveredThrough: string | null
  firstTaggedDay: string | null
}

// why(invariant): days after the settled day are not "late", they are not due yet, so the window an incomplete check covers ends at the settled day, and cost rows are read only to that cutoff. A window that starts after it gets the real cutoff (before fromDay), so an inverted day range reads no cost row and an imported but unsettled day is never counted; only the delivery checks are skipped.
export function agentCheckWindow(fromDay: string, throughDay: string, settledThrough: string): { toDay: string; skipDelivery: boolean } {
  const toDay = throughDay < settledThrough ? throughDay : settledThrough
  return { toDay, skipDelivery: toDay < fromDay }
}

export function dropDeliveryGap(list: AgentCostIncomplete[], skip: boolean): AgentCostIncomplete[] {
  return skip ? list.filter((r) => r.reason !== 'not-delivered' && r.reason !== 'not-usd') : list
}

type LinkRow = {
  project_id: string
  kind: AgentKind
  name: string
  a: string
  b: string
  delivered_through: string | null
  first_tagged_day: string | null
}

// why(invariant): links are read through the day asked about while cost rows stop at the settled day, so a manual agent linked today marks the total incomplete at once.
// why(invariant): the project totals add the agents' run cost and take their incompleteness from here, so the header, the summary and the alert worker read one rule; with the source off this runs no statement.
export async function fetchAgentTotalsForProjects(
  tx: Exec,
  projectIds: readonly string[],
  fromDay: string,
  throughDay: string,
  settledThrough: string,
): Promise<Map<string, ProjectAgentTotals>> {
  const out = new Map<string, ProjectAgentTotals>()
  if (!agentCostOn() || projectIds.length === 0) return out
  const win = agentCheckWindow(fromDay, throughDay, settledThrough)
  const ids = sql.param([...projectIds])
  const links = [
    ...(await tx.execute<LinkRow>(sql`
      SELECT l.project_id::text AS project_id, ag.kind, ag.name,
             greatest(l.from_day, ${fromDay}::date)::text AS a,
             least(coalesce(l.to_day, ${throughDay}::date), ${throughDay}::date)::text AS b,
             s.delivered_through::text AS delivered_through,
             s.first_tagged_day::text AS first_tagged_day
        FROM agent_project_link l
        JOIN agent ag ON ag.id = l.agent_id
        LEFT JOIN agent_cost_read_status s ON s.id = 1
       WHERE l.project_id = ANY(${ids}::uuid[])
         AND l.from_day <= ${throughDay}::date
         AND coalesce(l.to_day, ${throughDay}::date) >= ${fromDay}::date
    `)),
  ]
  if (links.length === 0) return out
  const costs = await tx.execute<{ project_id: string; day: string; cost_usd: string; no_usd: boolean }>(sql`
    SELECT l.project_id::text AS project_id, c.day::text AS day,
           coalesce(sum(c.cost_usd), 0)::text AS cost_usd,
           bool_or(c.cost_usd IS NULL) AS no_usd
      FROM agent_project_link l
      JOIN agent_cost_day c ON c.agent_id = l.agent_id
       AND c.day BETWEEN greatest(l.from_day, ${fromDay}::date) AND least(coalesce(l.to_day, ${win.toDay}::date), ${win.toDay}::date)
     WHERE l.project_id = ANY(${ids}::uuid[])
     GROUP BY l.project_id, c.day
  `)
  const sums = new Map<string, { daily: Map<string, number>; total: number; noUsdDays: number }>()
  for (const r of costs) {
    const s = sums.get(r.project_id) ?? { daily: new Map<string, number>(), total: 0, noUsdDays: 0 }
    s.daily.set(r.day, Number(r.cost_usd))
    s.total += Number(r.cost_usd)
    if (r.no_usd) s.noUsdDays += 1
    sums.set(r.project_id, s)
  }
  const byProject = new Map<string, LinkRow[]>()
  for (const l of links) byProject.set(l.project_id, [...(byProject.get(l.project_id) ?? []), l])
  for (const [projectId, ls] of byProject) {
    const names = new Map<string, { name: string; kind: AgentKind }>()
    for (const l of ls) names.set(`${l.kind}|${l.name}`, { name: l.name, kind: l.kind })
    const first = ls[0]!
    const s = sums.get(projectId)
    const foundrySpans = ls.filter((l) => l.kind === 'foundry').map((l) => ({ a: l.a, b: l.b }))
    out.set(projectId, {
      stillFillingDays: agentStillFillingDays({ foundrySpans, deliveredThrough: first.delivered_through, firstTaggedDay: first.first_tagged_day, settledThrough }),
      deliveredThrough: first.delivered_through,
      firstTaggedDay: first.first_tagged_day,
      costUsd: s?.total ?? 0,
      daily: s?.daily ?? new Map<string, number>(),
      agentCount: names.size,
      incomplete: dropDeliveryGap(
        agentIncompleteOf({
          agents: [...names.values()],
          foundrySpans,
          deliveredThrough: first.delivered_through,
          firstTaggedDay: first.first_tagged_day,
          noUsdDays: s?.noUsdDays ?? 0,
          settledThrough,
        }),
        win.skipDelivery,
      ),
    })
  }
  return out
}
