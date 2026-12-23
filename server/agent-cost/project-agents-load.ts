import { ONE_PROJECT_PAGE, type SpendWindow } from '../usage/complete-spend'
import { resolveProjectOwnGate } from '../usage/rollup-gate'
import {
  completeProjectSpendByMonthActivity,
  fetchProjectMonthlyBudgets,
  fetchProjectOlderMonthActivity,
} from '../usage/project-agent-reads'
import { REFRESH_DAYS } from '../workers/usage-rollup'
import { timePhase } from '../observability/request-timing'
import { shiftUtcDay } from '../../shared/reports/clock'
import type { ProjectAgentsResponse } from '../../shared/agent-cost/project-section'
import type { batchedReads } from '../db/batched-reads'
import { loadPartMapping } from './part-mapping'
import { fetchProjectAgentCost } from './project-agent-cost'
import { agentCheckWindow, dropDeliveryGap } from './project-agent-totals'
import { AGENT_SECTION_MONTHS, buildAgentSection, shiftMonth } from './project-agents-section'

type Reads = ReturnType<typeof batchedReads>

// why(invariant): null means no agent is linked to the project, so the route answers 404 and a project without agents shows nothing about them.
export async function loadProjectAgents(
  tx: Reads,
  project: { id: string; code: string; display_name: string; region_id: string },
  clock: { now: string; today: string; settledThrough: string },
  month: string | null = null,
  fullResourceIds = false,
): Promise<ProjectAgentsResponse | null> {
  const spanFirst = `${shiftMonth(clock.today.slice(0, 7), -(AGENT_SECTION_MONTHS - 1))}-01`
  const win = agentCheckWindow(spanFirst, clock.today, clock.settledThrough)
  const agent = await timePhase('mpa-agents', () => fetchProjectAgentCost(tx, project.id, spanFirst, win.toDay, clock.settledThrough, clock.today))
  if (agent.agents.length === 0) return null
  agent.incomplete = dropDeliveryGap(agent.incomplete, win.skipDelivery)

  const horizon = shiftUtcDay(clock.today, -REFRESH_DAYS)
  const recentFrom = spanFirst < horizon ? horizon : spanFirst
  const afterToday = shiftUtcDay(clock.today, 1)
  const window: SpendWindow = { startIso: `${recentFrom}T00:00:00.000Z`, endIso: `${afterToday}T00:00:00.000Z` }
  const own = await timePhase('mpa-gate', () => resolveProjectOwnGate(tx, clock.now, project.id, [window.startIso]))
  const page = { ...ONE_PROJECT_PAGE, own }
  const [recent, older, budgets, mapping] = await Promise.all([
    timePhase('mpa-recent', () => completeProjectSpendByMonthActivity(tx, project.id, window, page)),
    spanFirst < recentFrom
      ? timePhase('mpa-older', () => fetchProjectOlderMonthActivity(tx, project.id, spanFirst, recentFrom))
      : Promise.resolve({ rows: [], unpricedMonths: [], lowerBoundMonths: [] }),
    timePhase('mpa-budgets', () => fetchProjectMonthlyBudgets(tx, project.id, spanFirst.slice(0, 7), clock.today.slice(0, 7))),
    timePhase('mpa-mapping', () => loadPartMapping(tx, project.region_id)),
  ])
  return buildAgentSection({
    project: { code: project.code, display_name: project.display_name },
    today: clock.today,
    people: [...older.rows, ...recent.rows],
    unpricedMonths: [...new Set([...older.unpricedMonths, ...recent.unpricedMonths])].sort(),
    lowerBoundMonths: [...new Set([...older.lowerBoundMonths, ...recent.lowerBoundMonths])].sort(),
    mapping,
    agent,
    budgets,
    focusMonth: month,
    fullResourceIds,
  })
}
