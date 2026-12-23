import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { completeProjectCostCells, completeProjectSpend } from '../usage/complete-spend'
import { m365IncompleteNote } from '../../shared/usage/microsoft-surface'
import {
  fetchBilledNotOnAProject,
  fetchProjectChargebackCells,
} from '../reporting/project-chargeback'
import { billedSettled } from '../billed/billed-settled'
import { usageCountedThroughSql } from '../usage/usage-freshness'
import { copilotChargebackEnabled } from '../reports/copilot-mode'
import { agentCostOn } from '../agent-cost/config'
import { fetchFeedAgentCost } from '../agent-cost/feed-agent-cost'
import { resolveServerClock } from '../../shared/reports/clock'
import type {
  FeedDay,
  FeedNotOnAProject,
  FeedProject,
  NotOnAProjectReason,
  ProjectCostFeed,
  SystemScope,
} from '../../shared/system-access/types'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface FeedRequest {
  from: string
  to: string
  after: string | null
  limit: number
  project: string | null
  now: Date
}

const usd = (n: number): string => n.toFixed(6)

interface CandidateRow extends Record<string, unknown> {
  id: string
  code: string
  display_name: string
  region_code: string
}

// why(rbac): the scope (region_id or project id) is applied in this SQL and nowhere else; everything after reads only the ids that come back.
export async function scopedProjects(
  tx: Tx,
  scope: SystemScope,
  req: Pick<FeedRequest, 'after' | 'limit' | 'project'>,
): Promise<{ projects: CandidateRow[]; hasMore: boolean }> {
  const inScope =
    scope.kind === 'regions'
      ? sql`p.region_id = ANY(${sql.param([...scope.regionIds])}::uuid[])`
      : sql`p.id = ANY(${sql.param([...scope.projectIds])}::uuid[])`
  const rows = [
    ...(await tx.execute<CandidateRow>(sql`
      SELECT p.id::text AS id, p.code, p.display_name, r.code AS region_code
        FROM project p JOIN region r ON r.id = p.region_id
       WHERE ${inScope}
         AND (${req.after}::text IS NULL OR p.code > ${req.after}::text)
         AND (${req.project}::text IS NULL OR p.code = ${req.project}::text)
       ORDER BY p.code
       LIMIT ${req.limit + 1}`)),
  ]
  return { projects: rows.slice(0, req.limit), hasMore: rows.length > req.limit }
}

export async function buildProjectCostFeed(tx: Tx, scope: SystemScope, req: FeedRequest): Promise<ProjectCostFeed> {
  const { projects, hasMore } = await scopedProjects(tx, scope, req)
  const ids = projects.map((p) => p.id)
  const window = { startIso: `${req.from}T00:00:00.000Z`, endIso: `${req.to}T00:00:00.000Z` }

  const [attributed, billed, totals] = await Promise.all([
    completeProjectCostCells(tx, ids, window),
    fetchProjectChargebackCells(tx, ids, window),
    completeProjectSpend(tx, window, { projectIds: ids }),
  ])

  const byProject = new Map<string, Map<string, FeedDay>>()
  const dayOf = (projectId: string, day: string): FeedDay => {
    const days = byProject.get(projectId) ?? new Map<string, FeedDay>()
    byProject.set(projectId, days)
    const d = days.get(day) ?? { day, attributed: [], billed: [] }
    days.set(day, d)
    return d
  }
  for (const c of attributed) {
    dayOf(c.projectId, c.day).attributed.push({ tool: c.tool, kind_of_work: c.kindOfWork, cost_usd: usd(c.costUsd) })
  }
  for (const c of billed) {
    dayOf(c.projectId, c.day).billed.push({ tool: c.tool ?? 'unknown', cost_usd: usd(c.usd) })
  }
  // why(invariant): off, no agent statement runs and no project gains a key, so the response is byte-identical to a build without agent cost.
  const agentCost = agentCostOn()
    ? await fetchFeedAgentCost(tx, ids, req.from, req.to, resolveServerClock(req.now).settledThrough)
    : new Map()
  const out: FeedProject[] = []
  for (const p of projects) {
    const days = byProject.get(p.id)
    const agent = agentCost.get(p.id)
    if (!days && !agent) continue
    const incomplete = m365IncompleteNote(totals.get(p.id)?.m365?.unpricedMonths)
    out.push({
      code: p.code,
      name: p.display_name,
      region_code: p.region_code,
      ...(incomplete ? { dollars_incomplete: incomplete } : {}),
      days: days ? [...days.values()].sort((a, b) => a.day.localeCompare(b.day)) : [],
      ...(agent?.agentCost ? { agent_cost: agent.agentCost } : {}),
      ...(agent ? { agent_cost_coverage: agent.coverage } : {}),
    })
  }

  const [counted] = [...(await tx.execute<{ counted_through: string | null }>(sql`SELECT ${usageCountedThroughSql} AS counted_through`))]
  const settled = await billedSettled(tx, req.now, { from: req.from, to: req.to })
  // why(invariant): "settled through D" means every day from the window's first day to D is settled. A window whose first day is not settled has no such D, so it says null rather than skipping the hole.
  const fromStart = (s: { settledDays: string[]; settledThrough: string | null }): string | null =>
    s.settledDays[0] === req.from ? s.settledThrough : null

  // why(rbac): the unspread amount is a regions figure (people's region, as the Finance view homes it); a project scope has no region boundary to total over, so it carries none.
  let notOnAProject: FeedNotOnAProject | null = null
  const notOnAProjectReason: NotOnAProjectReason | null =
    scope.kind !== 'regions' ? 'project_scope' : req.project !== null ? 'filtered' : req.after !== null ? 'see_first_page' : null
  if (notOnAProjectReason === null && scope.kind === 'regions') {
    const n = await fetchBilledNotOnAProject(tx, scope.regionIds, window, { githubChargeback: copilotChargebackEnabled(), today: resolveServerClock(req.now).today })
    notOnAProject = {
      anthropic_usd: usd(n.anthropicUsd),
      github_usd: usd(n.githubUsd),
      // why(invariant): present only when OpenAI is charged; null is a charge of unknown size, and not complete means billed_usd is at least what is shown.
      ...(n.openai ? { openai_usd: n.openai.usd === null ? null : usd(n.openai.usd), openai_complete: n.openai.complete } : {}),
      billed_usd: usd(n.anthropicUsd + n.githubUsd + (n.openai?.usd ?? 0)),
      github_chargeback_enabled: n.githubChargebackEnabled,
      github_partial_months: n.githubPartialMonths,
    }
  }

  return {
    window: { from: req.from, to: req.to },
    as_of: req.now.toISOString(),
    settled_through: {
      billed: { anthropic: fromStart(settled.anthropic), github: fromStart(settled.github) },
      attributed_counted_through: counted?.counted_through ?? null,
    },
    projects: out,
    next_after: hasMore ? (projects.at(-1)?.code ?? null) : null,
    not_on_a_project: notOnAProject,
    not_on_a_project_reason: notOnAProjectReason,
  }
}
