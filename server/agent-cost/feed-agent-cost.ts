import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { fetchProjectAgentCostBatch, type ProjectAgentCostResult } from './project-agent-cost'
import { agentCheckWindow, dropDeliveryGap } from './project-agent-totals'
import { foundryAccountName } from '../../shared/agent-cost/types'
import type { FeedAgentCost, FeedAgentCoverage } from '../../shared/system-access/types'

type Exec = Pick<PostgresJsDatabase<Record<string, unknown>>, 'execute'>

const DAY_MS = 86_400_000
const dayBefore = (d: string): string => new Date(Date.parse(`${d}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10)

// why(invariant): pure shaping of the core read; a day with no USD figure is a row marked incomplete with cost null, never 0, and a manual agent has no per-agent figure so it gets no row.
export function toFeedAgentCost(r: ProjectAgentCostResult): FeedAgentCost | null {
  const byId = new Map(r.agents.map((a) => [a.id, a]))
  const rows: FeedAgentCost['rows'] = []
  for (const d of r.days) {
    const a = byId.get(d.agentId)
    if (!a || a.kind !== 'foundry') continue
    rows.push({
      day: d.day,
      kind: 'agent-run-cost',
      agent: a.name,
      foundry_resource: foundryAccountName(a.foundryResource),
      kind_of_work: null,
      cost_usd: d.costUsd === null ? null : d.costUsd.toFixed(6),
      incomplete: d.costUsd === null,
    })
  }
  if (rows.length === 0 && r.incomplete.length === 0) return null
  return { rows, incomplete: r.incomplete }
}

// why(invariant): coverage is stated for every project with a link in the window, rows or not, so a consumer can tell "no agent" from "an agent whose cost has not arrived".
export function toFeedAgentCoverage(r: ProjectAgentCostResult): FeedAgentCoverage {
  return { delivered_through: r.deliveredThrough, still_filling_days: r.stillFillingDays, incomplete: r.incomplete.length > 0 }
}

export interface FeedAgentProject {
  agentCost: FeedAgentCost | null
  coverage: FeedAgentCoverage
}

// why(perf): two statements read the links and cost days of the whole page, grouped by project in code, so statements stay constant however many projects are linked; only projects with a link in the window get an entry.
// why(invariant): cost rows stop at the cutoff agentCheckWindow gives (the last settled day, or none when the window starts after it), so a day still filling is not read as undelivered and an unsettled imported day is never counted, while links are read through the window's last day.
export async function fetchFeedAgentCost(
  tx: Exec,
  projectIds: string[],
  from: string,
  toExclusive: string,
  settledThrough: string,
): Promise<Map<string, FeedAgentProject>> {
  const out = new Map<string, FeedAgentProject>()
  if (projectIds.length === 0) return out
  const windowLast = dayBefore(toExclusive)
  if (windowLast < from) return out
  const win = agentCheckWindow(from, windowLast, settledThrough)
  const reads = await fetchProjectAgentCostBatch(tx, projectIds, from, win.toDay, settledThrough, windowLast)
  for (const [project_id, read] of reads) {
    read.incomplete = dropDeliveryGap(read.incomplete, win.skipDelivery)
    out.set(project_id, { agentCost: toFeedAgentCost(read), coverage: toFeedAgentCoverage(read) })
  }
  return out
}
