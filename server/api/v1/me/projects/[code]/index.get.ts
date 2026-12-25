import { createError, defineEventHandler, getRouterParam, getValidatedQuery } from 'h3'
import { sql as sqlRaw } from 'drizzle-orm'
import { z } from 'zod'
import { requireAuth } from '../../../../../auth/rbac'
import { isProjectAdmin } from '../../../../../auth/project-authority'
import { withRequestRls } from '../../../../../db/request-rls'
import { batchedReads } from '../../../../../db/batched-reads'
import { raiseSortMemory } from '../../../../../db/sort-memory'
import { timePhase } from '../../../../../observability/request-timing'
import {
  fetchProjectAllocation,
  fetchProjectVelocity,
  findProjectForAdmin,
  requireProjectMembership,
} from '../../../../../usage/consumption'
import { fetchUntaggedPressure } from '../../../../../usage/project-detail'
import { fetchProjectCopilotByRepository } from '../../../../../usage/project-copilot-by-repository'
import { projectAssignedLines } from '../../../../../assignments/read'
import { peopleGrant } from '../../../../../assignments/http'
import { resolveProjectOwnGate } from '../../../../../usage/rollup-gate'
import {
  ONE_PROJECT_PAGE,
  type OneProjectReadOptions,
  completeOneProjectSpend,
  completeProjectMemberLaneExclusions,
  completeProjectPeople,
  projectAssignedFreshness,
  projectTotalUsd,
  type SpendWindow,
} from '../../../../../usage/complete-spend'
import {
  archivedThroughOnce,
  spendBySurface,
  surfaceLines,
  type SpendQuery,
} from '../../../../../usage/spend'
import {
  GOV_VELOCITY_SPIKE_THRESHOLD,
  resolveGovernanceSetting,
} from '../../../../../utils/governance-settings'
import { momPaceWindow, resolveReportWindow } from '../../../../../reporting/params'
import { providerStatesForWindow } from '../../../../../reports/settling'
import { reportCoverageMeta } from '../../../../../reports/coverage-meta'
import { MONTH_REGEX } from '../../../../../utils/period'
import { loadTeamChange } from '../../../../../projects/team-change'
import { requestClock } from '../../../../../utils/request-clock'
import { parseSpendLens } from '../../../../../../shared/usage/lens'
import { m365IncompleteNote } from '../../../../../../shared/usage/microsoft-surface'
import { codexLowerBoundUsd } from '../../../../../../shared/usage/openai-surface'
import { remainingAmount, restOfPeople, statedAmount } from '../../../../../../shared/projects/people-list'
import { combinedIncompleteNote } from '../../../../../../shared/agent-cost/incomplete-words'
import { fetchAgentTotalsForProjects } from '../../../../../agent-cost/project-agent-totals'
import { m365ProjectSessions } from '../../../../../usage/m365-project-sessions'
import type { MeProjectChargebackResponse } from '../../../../../../shared/reports/project-chargeback'
import {
  fetchProjectChargebackContributors,
  fetchProjectChargebackSeries,
} from '../../../../../reporting/project-chargeback'

const ProjectWindowQuery = z
  .object({
    month: z.string().regex(MONTH_REGEX).optional(),
    from: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    to: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    lane: z.unknown().optional(),
  })

const DAY_MS = 86_400_000

// why(invariant): the agent read covers the window's days up to today, never beyond (the server owns the clock via the caller's `today`).
function agentThroughFor(today: string) {
  return (endIso: string): string => {
    const last = new Date(Date.parse(endIso) - 1).toISOString().slice(0, 10)
    return last < today ? last : today
  }
}

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const codeParsed = z
    .string()
    .min(1)
    .max(120)
    .safeParse(getRouterParam(event, 'code'))
  if (!codeParsed.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid project code' })
  }
  const query = await getValidatedQuery(event, (d) => ProjectWindowQuery.parse(d))
  const lane = parseSpendLens(query.lane)
  const clock = requestClock(event)
  const agentThrough = agentThroughFor(clock.today)
  const now = new Date(clock.now)
  const win = resolveReportWindow(query, { now })
  const window: SpendWindow = { startIso: win.startIso, endIso: win.endIso }

  const spanDays = Math.round((Date.parse(win.endIso) - Date.parse(win.startIso)) / DAY_MS)
  const elapsedDays = Math.max(
    0,
    Math.min(Math.ceil((now.getTime() - Date.parse(win.startIso)) / DAY_MS), spanDays),
  )

  return await withRequestRls(event, async (rtx) => {
    await raiseSortMemory(rtx)
    const tx = batchedReads(rtx)
    let project = await timePhase('mp-project', () => requireProjectMembership(tx, session.teammateId, codeParsed.data))
    if (!project) {
      const asAdmin = await timePhase('mp-project-admin', () => findProjectForAdmin(tx, codeParsed.data))
      if (asAdmin && isProjectAdmin(session, asAdmin.region_id)) project = asAdmin
    }
    if (!project) {
      throw createError({
        statusCode: 404,
        statusMessage: 'Project not found',
        data: {
          type: 'https://tokenscope.example.com/errors/not-found',
          title: 'Project not found',
          status: 404,
          detail: 'No project with this code among your current memberships.',
        },
      })
    }

    const projectId = project.id
    // why(invariant): the manager named is the one My projects names: the first current manager by name.
    const viewerRowsQ = timePhase('mp-viewer', () => tx.execute<{ role: string | null; manager_name: string | null }>(sqlRaw`
      SELECT
        (SELECT role FROM project_assignment
          WHERE project_id = ${projectId}::uuid AND teammate_id = ${session.teammateId}::uuid AND effective @> now()
          LIMIT 1) AS role,
        (SELECT mt.display_name FROM project_assignment pm JOIN teammate mt ON mt.id = pm.teammate_id
          WHERE pm.project_id = ${projectId}::uuid AND pm.role = 'manager' AND pm.effective @> now()
          ORDER BY mt.display_name NULLS LAST, mt.id LIMIT 1) AS manager_name
    `))
    const poolRowsQ = timePhase('mp-pool', () => tx.execute<{ id: string; kind: string }>(sqlRaw`
      SELECT id::text AS id, allocation_kind AS kind FROM allocation
      WHERE scope_type = 'project' AND scope_id = ${projectId}::uuid
        AND teammate_id IS NULL AND allocation_kind IN ('baseline', 'top-up')
        AND effective @> now()
      ORDER BY (allocation_kind = 'baseline') DESC, lower(effective) DESC, id
      LIMIT 1
    `))
    const viewerReads = Promise.all([viewerRowsQ, poolRowsQ])
    const found = project
    const viewerFrom = ([viewerRows, poolRows]: [Iterable<{ role: string | null; manager_name: string | null }>, Iterable<{ id: string; kind: string }>]) => {
      const viewerRow = [...viewerRows][0]
      const viewerRole = viewerRow?.role ?? 'member'
      const pool = [...poolRows][0]
      return {
        role: viewerRole,
        access: found.access,
        budget_allocation_id: pool?.kind === 'baseline' ? pool.id : null,
        budget_topup_allocation_id: pool?.kind === 'top-up' ? pool.id : null,
        can_manage: viewerRole === 'manager' || isProjectAdmin(session, found.region_id),
        manager_name: viewerRow?.manager_name ?? null,
      }
    }
    const projectBlock = {
      id: project.id,
      code: project.code,
      display_name: project.display_name,
      type: project.type,
      wbs_code: project.wbs_code,
      pursuit_outcome: project.pursuit_outcome,
      end_date: project.end_date,
      last_day: project.last_day,
      ended: project.ended,
    }
    const windowBlock = {
      from: win.from,
      to: win.to,
      is_month: win.isMonth,
      month: win.monthStr,
      days_elapsed: elapsedDays,
      days_in_window: spanDays,
    }
    // why(rbac): a cou-owner viewer is not a member: aggregates only, never the named per-developer rows.
    const namedMembersVisible = project.access === 'member'

    if (lane === 'chargeback') {
      const [viewerRead, cb, contributors] = await Promise.all([
        viewerReads,
        timePhase('mp-cb-series', () => fetchProjectChargebackSeries(tx, project.id, window)),
        timePhase('mp-cb-contributors', () => fetchProjectChargebackContributors(tx, project.id, window)),
      ])
      const viewer = viewerFrom(viewerRead)
      const anthropic = providerStatesForWindow(
        { monthStr: win.monthStr, endIso: win.endIso },
        now,
      ).find((s) => s.vendor === 'anthropic')!
      const body: MeProjectChargebackResponse = {
        viewer,
        project: projectBlock,
        window: windowBlock,
        lane,
        chargeback: {
          total_usd: cb.totalUsd.toFixed(2),
          series: cb.series.map((d) => ({ date: d.date, cost_usd: d.usd.toFixed(2) })),
          contributors: {
            members: namedMembersVisible
              ? contributors.map((c) => ({
                  teammate_id: c.teammate_id,
                  display_name: c.display_name,
                  email: c.email,
                  cost_usd: Number(c.usd).toFixed(2),
                }))
              : [],
            member_count: contributors.length,
          },
          settling: anthropic,
        },
      }
      return body
    }

    const velocityThresholdP = timePhase('mp-dial', () =>
      resolveGovernanceSetting(tx, GOV_VELOCITY_SPIKE_THRESHOLD, project.region_id),
    )
    const velocityP = velocityThresholdP.then((t) => timePhase('mp-velocity', () => fetchProjectVelocity(tx, projectId, t, clock.settledThrough)))
    velocityP.catch(() => undefined)

    const ownGate = await timePhase('mp-gate-members', () =>
      resolveProjectOwnGate(tx, clock.now, project.id, [
        window.startIso,
        ...(win.isMonth && win.monthRange ? [momPaceWindow(win.monthRange, now).startIso] : []),
      ]),
    )
    const page: OneProjectReadOptions = { ...ONE_PROJECT_PAGE, own: ownGate }
    // why(invariant): every spend card of the page reads through one scope and one clock, so the surfaces answer for the same rows as the total beside them.
    const archivedThrough = archivedThroughOnce(tx)
    const spendQuery = (w: SpendWindow): SpendQuery => ({ scope: { projectIds: [project.id], read: page }, window: w, clock, archivedThrough })
    const [
      viewerRead,
      m365Sessions,
      spend,
      allocation,
      people,
      untagged,
      laneExclusions,
      coverage,
      assignedFreshness,
      agentTotals,
      teamChange,
      copilotByRepository,
      copilotSurfaces,
    ] = await Promise.all([
      viewerReads,
      timePhase('mp-m365-sessions', () => m365ProjectSessions(tx, projectId, window)),
      timePhase('mp-spend', () => completeOneProjectSpend(tx, project.id, window, page)),
      // why(invariant): the budget is the chosen period's, its UTC months added up, as the spend beside it is the period's.
      timePhase('mp-allocation', () => fetchProjectAllocation(tx, project.id, window)),
      timePhase('mp-people', () => completeProjectPeople(tx, project.id, window, page)),
      timePhase('mp-untagged', () => fetchUntaggedPressure(tx, project.id, window)),
      timePhase('mp-exclusions', () => completeProjectMemberLaneExclusions(tx, project.id, window)),
      timePhase('mp-coverage', () => reportCoverageMeta(tx)),
      timePhase('mp-assigned-fresh', () => projectAssignedFreshness(tx, project.id, window)),
      timePhase('mp-agents', () => fetchAgentTotalsForProjects(tx, [project.id], win.startIso.slice(0, 10), agentThrough(win.endIso), clock.settledThrough)),
      namedMembersVisible && win.isMonth ? loadTeamChange(tx, project.id, win, clock.settledThrough, page) : Promise.resolve(null),
      timePhase('mp-copilot-repos', () => fetchProjectCopilotByRepository(tx, project.id, window, clock.settledThrough, namedMembersVisible || isProjectAdmin(session, project.region_id))),
      timePhase('mp-copilot-surfaces', async () => surfaceLines((await spendBySurface(tx, spendQuery(window), { totalsOnly: true })).rows)),
    ])
    // why(rbac): someone who is not on the project sees no other person's row, and still their own.
    const listed = (m: { teammateId: string }) => namedMembersVisible || m.teammateId === session.teammateId
    const members = people.members.filter(listed)
    const others = people.members.filter((m) => !listed(m))
    const viewer = viewerFrom(viewerRead)
    const assignedLinesP = timePhase('mp-assigned-lines', () =>
      projectAssignedLines(tx, people.assigned, clock.today, () => peopleGrant(event, tx, session)),
    )
    assignedLinesP.catch(() => undefined)
    const agentTotal = agentTotals.get(project.id)
    const windowUsd = projectTotalUsd(spend, agentTotal?.costUsd ?? 0)
    const m365Incomplete = combinedIncompleteNote(m365IncompleteNote(spend.m365?.unpricedMonths), agentTotal?.incomplete ?? [])

    const totalFloor = !!m365Incomplete || spend.unpricedLeftOut === true
    const windowCost = (totalFloor ? codexLowerBoundUsd(windowUsd) : windowUsd).toFixed(2)
    const assignedAll = statedAmount({ usd: spend.assignedUsd, unpriced: people.assigned.some((a) => a.unpriced) })
    const agentCost = agentTotal ? statedAmount({ usd: agentTotal.costUsd, unpriced: agentTotal.incomplete.length > 0 }) : null
    const priced = (m: (typeof members)[number]) => ({ usd: m.costUsd, unpriced: m.unpriced })
    const total = { usd: windowCost, floor: totalFloor }
    const beside = [assignedAll.cost_usd, ...(agentCost ? [agentCost.cost_usd] : [])]
    const othersAmount = others.length ? remainingAmount(others.map(priced), total, [...beside, ...members.map((m) => statedAmount(priced(m)).cost_usd)]) : null

    const [velocity, { lines: assignedLines, other: assignedOther }] = await Promise.all([velocityP, assignedLinesP])

    return {
      viewer,
      project: projectBlock,
      window: windowBlock,
      lane,
      budget: {
        window_cost_usd: windowCost,
        allocation_usd: allocation.toFixed(2),
        ...(m365Incomplete ? { dollars_incomplete: m365Incomplete } : {}),
        ...((agentTotal?.incomplete.length ?? 0) > 0 ? { agent_incomplete: true } : {}),
        ...(spend.unpricedLeftOut ? { lower_bound: true as const } : {}),
        // why(invariant): window_cost_usd stays the budget total; the agents' part rides beside it, so the page lists agent charges on their own line and never as the people's own.
        ...(agentCost ? { agent_cost_usd: agentCost.cost_usd } : {}),
      },
      ...(m365Sessions.length ? { m365_sessions: m365Sessions } : {}),
      lane_coverage: {
        otel_usd: spend.otelUsd.toFixed(2),
        reconciled_usd: spend.reconciledUsd.toFixed(2),
        assigned_usd: assignedAll.cost_usd,
        assigned_people: spend.assignedPeople,
        member_ingest_only_usd: laneExclusions.memberIngestOnlyUsd.toFixed(2),
        member_ingest_only_tools: laneExclusions.memberIngestOnlyTools,
      },
      velocity,
      team: {
        members: members.map((m) => ({
              teammate_id: m.teammateId,
              display_name: m.displayName,
              email: m.email,
              ...statedAmount(priced(m)),
              tokens: m.tokens,
              active_days: m.activeDays,
              cost_per_active_day: m.activeDays > 0 ? statedAmount({ usd: m.costUsd / m.activeDays, unpriced: m.unpriced }).cost_usd : '0.00',
              last_event: m.lastEvent,
            })),
        member_count: people.members.length,
        rest: restOfPeople(members.map(priced), total, beside),
        others: othersAmount,
        // why(rbac): the change column and the mover sentence name people, so they exist only where the named rows do; asking is for a manager and never about oneself.
        ...(teamChange
          ? {
              change: {
                ...teamChange.change,
                can_ask: viewer.can_manage && teamChange.change.mover_teammate_id !== null && teamChange.change.mover_teammate_id !== session.teammateId,
              },
            }
          : {}),
        assigned: assignedLines.map((a) => ({
          assignment_id: a.id,
          units: a.units,
          named_count: a.namedCount,
          covered_count: a.coveredCount,
          from_day: a.fromDay,
          to_day: a.toDay,
          people: a.people,
          // why(security): an amount that is withheld says nothing of itself, not even that part of it has no price.
          ...(a.amountShown ? statedAmount({ usd: a.costUsd, unpriced: a.unpriced }) : { cost_usd: null }),
        })),
        assigned_other: assignedOther
          ? { assignments: assignedOther.assignments, ...statedAmount({ usd: assignedOther.costUsd, unpriced: assignedOther.unpriced }) }
          : null,
        assigned_usd: assignedAll.cost_usd,
        ...(assignedAll.lower_bound ? { assigned_lower_bound: true as const } : {}),
        assigned_people: spend.assignedPeople,
        assigned_freshness: assignedFreshness
          ? { state: assignedFreshness.state, as_of: assignedFreshness.asOf }
          : null,
      },
      // why(invariant): beside the page, never in window_cost_usd or any other total.
      copilot_by_repository: copilotByRepository,
      copilot_surfaces: copilotSurfaces,
      untagged_pressure: untagged,
      providerStates: providerStatesForWindow(
        { monthStr: win.monthStr, endIso: win.endIso },
        now,
      ),
      coverage,
    }
  }, { isolationLevel: 'repeatable read' })
})
