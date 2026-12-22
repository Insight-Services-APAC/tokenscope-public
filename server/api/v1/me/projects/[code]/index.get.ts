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
  fetchAdvisorySpend,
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
  completeProjectSpendByMember,
  projectAssignedFreshness,
  projectTotalUsd,
  type ProjectMemberSpend,
  type SpendWindow,
} from '../../../../../usage/complete-spend'
import {
  archivedThroughOnce,
  spendByActivity,
  spendBySurface,
  spendModelSeriesWithTaggedDays,
  surfaceLines,
  toKindRows,
  toModelRows,
  toSeriesRows,
  type SpendQuery,
} from '../../../../../usage/spend'
import { aggregateFreshnessMinutes } from '../../../../../usage/freshness'
import {
  GOV_VELOCITY_SPIKE_THRESHOLD,
  resolveGovernanceSetting,
} from '../../../../../utils/governance-settings'
import { momPaceWindow, resolveReportWindow } from '../../../../../reporting/params'
import { providerStatesForWindow } from '../../../../../reports/settling'
import { reportCoverageMeta } from '../../../../../reports/coverage-meta'
import { MONTH_REGEX } from '../../../../../utils/period'
import { compareWindows, loadTeamChange, type MemberSpendReader } from '../../../../../projects/team-change'
import { requestClock } from '../../../../../utils/request-clock'
import { shiftUtcDay } from '../../../../../../shared/reports/clock'
import { WindowQuery } from '../../../../../../shared/schemas/usage'
import { parseSpendLens } from '../../../../../../shared/usage/lens'
import { m365IncompleteNote } from '../../../../../../shared/usage/microsoft-surface'
import { combinedIncompleteNote } from '../../../../../../shared/agent-cost/incomplete-words'
import { fetchAgentTotalsForProjects } from '../../../../../agent-cost/project-agent-totals'
import { agentCostThrough, projectAgentChart } from '../../../../../agent-cost/project-agent-chart'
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
  .merge(WindowQuery)

const DAY_MS = 86_400_000

const ADVISORY_BASIS = 'otel-aggregate-all-identities' as const

// why(invariant): the agent read covers the window's days up to today, never beyond (the server owns the clock via the caller's `today`).
function agentThroughFor(today: string) {
  return (endIso: string): string => {
    const last = new Date(Date.parse(endIso) - 1).toISOString().slice(0, 10)
    return last < today ? last : today
  }
}

function pctDelta(cur: number, prev: number): number | null {
  if (!(prev > 0)) return null
  return Number(((cur - prev) / prev).toFixed(4))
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

  const burnDays = query.window
  const burnFrom = shiftUtcDay(clock.settledThrough, -(burnDays - 1))
  const burnWindow: SpendWindow = {
    startIso: `${burnFrom}T00:00:00.000Z`,
    endIso: `${shiftUtcDay(clock.today, 1)}T00:00:00.000Z`,
  }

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
    const viewerRowsQ = timePhase('mp-viewer', () => tx.execute<{ role: string }>(sqlRaw`
      SELECT role FROM project_assignment
      WHERE project_id = ${projectId}::uuid
        AND teammate_id = ${session.teammateId}::uuid
        AND effective @> now()
      LIMIT 1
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
    const viewerFrom = ([viewerRows, poolRows]: [Iterable<{ role: string }>, Iterable<{ id: string; kind: string }>]) => {
      const viewerRole = [...viewerRows][0]?.role ?? 'member'
      const pool = [...poolRows][0]
      return {
        role: viewerRole,
        access: found.access,
        budget_allocation_id: pool?.kind === 'baseline' ? pool.id : null,
        budget_topup_allocation_id: pool?.kind === 'top-up' ? pool.id : null,
        can_manage: viewerRole === 'manager' || isProjectAdmin(session, found.region_id),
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
        burnWindow.startIso,
        ...(win.isMonth && win.monthRange ? [momPaceWindow(win.monthRange, now).startIso] : []),
      ]),
    )
    const page: OneProjectReadOptions = { ...ONE_PROJECT_PAGE, own: ownGate }
    // why(perf): the team table's "vs last month" and the compare tiles read the same two windows (compareWindows), so each window's member spend is read once
    const memberSpendReads = new Map<string, Promise<ProjectMemberSpend[]>>()
    const memberSpend: MemberSpendReader = (phase, w) => {
      const key = `${w.startIso}|${w.endIso}`
      let read = memberSpendReads.get(key)
      if (!read) {
        read = timePhase(phase, () => completeProjectSpendByMember(tx, projectId, w, page))
        memberSpendReads.set(key, read)
      }
      return read
    }
    // why(invariant): spend, agents, active people and untagged spend all compare on the settled-day window when there is one, each side read over its own window; only without one (no settled day yet) do people and untagged fall back to the month-to-date pace window, whose current side is the page's own read.
    const readPrevious = (prevWindow: SpendWindow, paceWindow: SpendWindow) =>
      Promise.all([
        timePhase('mp-prev-spend', () => completeOneProjectSpend(tx, projectId, prevWindow, page)),
        memberSpend('mp-prev-members', paceWindow),
        timePhase('mp-prev-untagged', () => fetchUntaggedPressure(tx, projectId, paceWindow)),
        // why(invariant): the tile shows people's spend plus the agents' run cost, so last month's side adds the agents' run cost the same way; with the source off this runs no statement.
        timePhase('mp-prev-agents', () => fetchAgentTotalsForProjects(tx, [projectId], prevWindow.startIso.slice(0, 10), agentThrough(prevWindow.endIso), clock.settledThrough)),
      ])
    // why(invariant): the tiles compare the same settled days as the team table's "vs last month" (compareWindows): the first N whole settled UTC days of each month, never the still-filling day, so the page has one rule and the tile and the table agree. Each side is read over its own settled window.
    const cmp = win.isMonth && win.monthRange ? compareWindows(win, clock.settledThrough) : null
    // why(perf): the settled-day compare reads depend only on the clock, so they leave with the page's own reads instead of in a second round after them; a project with no activity yet discards them
    const settledCompare = cmp && elapsedDays >= 3
      ? {
          prev: readPrevious(cmp.previous, cmp.previous),
          curMembers: cmp.current.endIso !== window.endIso ? memberSpend('mp-cur-members', cmp.current) : null,
          curUntagged: cmp.current.endIso !== window.endIso ? timePhase('mp-cur-untagged', () => fetchUntaggedPressure(tx, projectId, cmp.current)) : null,
          curSettled: timePhase('mp-cur-settled-spend', () => completeOneProjectSpend(tx, projectId, cmp.current, page)),
        }
      : null
    if (settledCompare) {
      for (const read of [settledCompare.prev, settledCompare.curMembers, settledCompare.curUntagged, settledCompare.curSettled]) read?.catch(() => undefined)
    }
    // why(perf): the burn card's tagged days and the money by model come out of the series' own scan, not a second and a third scan of the same rows.
    // why(invariant): every spend card of the page reads through one scope and one clock, so the model bars, the activity mix and the surfaces answer for the same rows as the total beside them.
    const archivedThrough = archivedThroughOnce(tx)
    const spendQuery = (w: SpendWindow): SpendQuery => ({ scope: { projectIds: [project.id], read: page }, window: w, clock, archivedThrough })
    const seriesPair = timePhase('mp-series', () =>
      spendModelSeriesWithTaggedDays(tx, spendQuery(window), window, burnWindow),
    )
    const [
      viewerRead,
      m365Sessions,
      spend,
      allocation,
      seriesByModel,
      modelMix,
      people,
      activityMix,
      untagged,
      laneExclusions,
      aggregateMinutes,
      coverage,
      assignedRows,
      burnSeriesByModel,
      burnTaggedDays,
      burnAdvisory,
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
      seriesPair.then((s) => toSeriesRows(s.series[0].rows)),
      seriesPair.then((s) => toModelRows(s.mix.rows)),
      timePhase('mp-people', () => completeProjectPeople(tx, project.id, window, page)),
      timePhase('mp-activity', async () => toKindRows((await spendByActivity(tx, spendQuery(window))).rows)),
      timePhase('mp-untagged', () => fetchUntaggedPressure(tx, project.id, window)),
      timePhase('mp-exclusions', () => completeProjectMemberLaneExclusions(tx, project.id, window)),
      timePhase('mp-aggregate-fresh', () => aggregateFreshnessMinutes(tx, 'project', project.id)),
      timePhase('mp-coverage', () => reportCoverageMeta(tx)),
      timePhase('mp-assigned-count', () => tx.execute<{ n: string }>(sqlRaw`
        SELECT COUNT(DISTINCT pa.teammate_id)::text AS n
        FROM project_assignment pa
        WHERE pa.project_id = ${project.id}::uuid AND pa.effective @> now()
      `)),
      seriesPair.then((s) => toSeriesRows(s.series[1].rows)),
      seriesPair.then((s) => s.taggedDays),
      timePhase('mp-advisory', () => fetchAdvisorySpend(tx, 'project', project.id, burnWindow)),
      timePhase('mp-assigned-fresh', () => projectAssignedFreshness(tx, project.id, window)),
      timePhase('mp-agents', () => fetchAgentTotalsForProjects(tx, [project.id], win.startIso.slice(0, 10), agentThrough(win.endIso), clock.settledThrough)),
      namedMembersVisible && win.isMonth ? loadTeamChange(tx, project.id, win, clock.settledThrough, page, memberSpend) : Promise.resolve(null),
      timePhase('mp-copilot-repos', () => fetchProjectCopilotByRepository(tx, project.id, window, clock.settledThrough)),
      timePhase('mp-copilot-surfaces', async () => surfaceLines((await spendBySurface(tx, spendQuery(window), { totalsOnly: true })).rows)),
    ])
    const members = people.members
    const viewer = viewerFrom(viewerRead)
    const assignedLinesP = timePhase('mp-assigned-lines', () =>
      projectAssignedLines(tx, people.assigned, clock.today, () => peopleGrant(event, tx, session)),
    )
    assignedLinesP.catch(() => undefined)
    const agentTotal = agentTotals.get(project.id)
    const agentChart = agentTotal
      ? projectAgentChart(agentTotal, { fromDay: win.startIso.slice(0, 10), throughDay: agentThrough(win.endIso), today: clock.today })
      : null
    const windowUsd = projectTotalUsd(spend, agentTotal?.costUsd ?? 0)
    const m365Incomplete = combinedIncompleteNote(m365IncompleteNote(spend.m365?.unpricedMonths), agentTotal?.incomplete ?? [])
    const assignedMembers = Number([...assignedRows][0]?.n ?? 0)

    const advisoryUncoveredDays =
      burnAdvisory === null
        ? 0
        : [...burnTaggedDays].filter((d) => !burnAdvisory.materialisedDays.has(d)).length

    let emptyReason: string | null = null
    let spendPct: number | null = null
    let burnPct: number | null = null
    let activeMembersAbs: number | null = null
    let untaggedPct: number | null = null
    const frontierMs = [...members, ...people.assigned].reduce((a, m) => {
      const t = m.lastEvent ? Date.parse(m.lastEvent) : NaN
      return Number.isFinite(t) && t > a ? t : a
    }, 0)
    let prevReads: ReturnType<typeof readPrevious> | null = null
    let curSettledRead: ReturnType<typeof completeOneProjectSpend> | null = null
    let curMembersRead: ReturnType<typeof completeProjectSpendByMember> | null = null
    let curUntaggedRead: ReturnType<typeof fetchUntaggedPressure> | null = null
    let asOf = new Date(0)
    let prevDays = 0
    let compareDays: number | null = null
    let paceDays: number | null = null
    const daysOf = (w: SpendWindow) => Math.round((Date.parse(w.endIso) - Date.parse(w.startIso)) / DAY_MS)
    if (!win.isMonth || !win.monthRange) {
      emptyReason = 'no month-on-month for a custom range'
    } else if (elapsedDays < 3 || frontierMs === 0) {
      emptyReason = 'too early to compare'
    } else if (cmp && settledCompare) {
      compareDays = cmp.days
      prevDays = cmp.days
      asOf = new Date(Date.parse(cmp.current.endIso) - DAY_MS)
      prevReads = settledCompare.prev
      curMembersRead = settledCompare.curMembers
      curUntaggedRead = settledCompare.curUntagged
      curSettledRead = settledCompare.curSettled
    } else {
      asOf = new Date(frontierMs)
      const prevWindow = momPaceWindow(win.monthRange, asOf)
      prevDays = daysOf(prevWindow)
      paceDays = prevDays
      prevReads = readPrevious(prevWindow, prevWindow)
    }
    // why(invariant): a discarded comparison still finishes inside the transaction (a read can queue a second statement), and its result or error is ignored
    const discarded = settledCompare && prevReads !== settledCompare.prev
      ? Promise.allSettled([settledCompare.prev, settledCompare.curMembers, settledCompare.curUntagged, settledCompare.curSettled])
      : null
    const [velocity, { lines: assignedLines, other: assignedOther }, prev, curSettled, curMembers, curUntagged] = await Promise.all([
      velocityP,
      assignedLinesP,
      prevReads,
      curSettledRead,
      curMembersRead,
      curUntaggedRead,
      discarded,
    ])
    if (prev) {
      const [prevSpend, prevMembers, prevUntagged, prevAgents] = prev
      const prevUsd = prevSpend.costUsd + (prevAgents.get(projectId)?.costUsd ?? 0)
      // why(invariant): the current side counts people and agents through the same last day as the previous side; days after it have no counterpart and would read as growth. On the settled-day rule people's side is read exactly over the settled window, as the previous side is, so no rounded row is subtracted from an exact total.
      const throughDay = asOf.toISOString().slice(0, 10)
      const peopleUsd = curSettled ? curSettled.costUsd : spend.costUsd
      const likeForLikeUsd = peopleUsd + agentCostThrough(agentTotal?.daily ?? new Map<string, number>(), throughDay)
      spendPct = pctDelta(likeForLikeUsd, prevUsd)
      const frontierDay = compareDays ?? Math.max(1, asOf.getUTCDate())
      burnPct = pctDelta(likeForLikeUsd / frontierDay, prevDays > 0 ? prevUsd / prevDays : 0)
      activeMembersAbs = (curMembers ?? members).length - prevMembers.length
      untaggedPct = pctDelta(Number((curUntagged ?? untagged).cost_usd), Number(prevUntagged.cost_usd))
    }

    const memberTotal = members.reduce((a, m) => a + m.costUsd, 0)
    const top2 = members.slice(0, 2).reduce((a, m) => a + m.costUsd, 0)

    return {
      viewer,
      project: projectBlock,
      window: windowBlock,
      lane,
      budget: {
        window_cost_usd: windowUsd.toFixed(2),
        allocation_usd: allocation.toFixed(2),
        ...(m365Incomplete ? { dollars_incomplete: m365Incomplete } : {}),
        ...((agentTotal?.incomplete.length ?? 0) > 0 ? { agent_incomplete: true } : {}),
        ...(spend.unpricedLeftOut ? { lower_bound: true as const } : {}),
        // why(invariant): window_cost_usd stays the budget total; the agents' part rides beside it so the placement bar gives agent charges their own segment instead of calling them the people's own placing.
        ...(agentChart ? { agent_cost_usd: agentChart.cost_usd } : {}),
      },
      ...(agentChart ? { agent: agentChart } : {}),
      ...(m365Sessions.length ? { m365_sessions: m365Sessions } : {}),
      lane_coverage: {
        otel_usd: spend.otelUsd.toFixed(2),
        reconciled_usd: spend.reconciledUsd.toFixed(2),
        assigned_usd: spend.assignedUsd.toFixed(2),
        assigned_people: spend.assignedPeople,
        member_ingest_only_usd: laneExclusions.memberIngestOnlyUsd.toFixed(2),
        member_ingest_only_tools: laneExclusions.memberIngestOnlyTools,
      },
      velocity,
      hero: {
        active_members: members.length,
        assigned_members: assignedMembers,
        deltas: {
          basis: 'vs last month',
          compare_days: compareDays,
          pace_days: paceDays,
          empty_reason: emptyReason,
          spend_pct: spendPct,
          burn_pct: burnPct,
          active_members_abs: activeMembersAbs,
          untagged_pct: untaggedPct,
        },
      },
      series_by_model: seriesByModel,
      burn: {
        window_days: burnDays,
        from: burnFrom,
        settled_to: clock.settledThrough,
        to: clock.today,
        series_by_model: burnSeriesByModel,
        advisory_cost_usd: burnAdvisory === null ? null : burnAdvisory.usd.toFixed(2),
        advisory_uncovered_days: advisoryUncoveredDays,
        advisory_basis: ADVISORY_BASIS,
      },
      mix: {
        by_model: modelMix,
        by_activity: activityMix.map((a) => ({
          activity: a.activity,
          cost_usd: a.costUsd.toFixed(2),
          tokens: a.tokens,
        })),
      },
      team: {
        members: namedMembersVisible
          ? members.map((m) => ({
              teammate_id: m.teammateId,
              display_name: m.displayName,
              email: m.email,
              cost_usd: m.costUsd.toFixed(2),
              tokens: m.tokens,
              active_days: m.activeDays,
              cost_per_active_day: m.activeDays > 0 ? (m.costUsd / m.activeDays).toFixed(2) : '0.00',
              last_event: m.lastEvent,
            }))
          : [],
        member_count: members.length,
        // why(rbac): the change column and the mover sentence name people, so they exist only where the named rows do; asking is for a manager and never about oneself.
        ...(teamChange
          ? {
              change: {
                ...teamChange.change,
                can_ask: viewer.can_manage && teamChange.change.mover_teammate_id !== null && teamChange.change.mover_teammate_id !== session.teammateId,
              },
            }
          : {}),
        concentration_top2_share:
          memberTotal > 0 ? Number((top2 / memberTotal).toFixed(4)) : null,
        assigned: assignedLines.map((a) => ({
          assignment_id: a.id,
          units: a.units,
          named_count: a.namedCount,
          covered_count: a.coveredCount,
          from_day: a.fromDay,
          to_day: a.toDay,
          people: a.people,
          cost_usd: a.amountShown ? a.costUsd.toFixed(2) : null,
        })),
        assigned_other: assignedOther
          ? { assignments: assignedOther.assignments, cost_usd: assignedOther.costUsd.toFixed(2) }
          : null,
        assigned_usd: spend.assignedUsd.toFixed(2),
        assigned_people: spend.assignedPeople,
        assigned_freshness: assignedFreshness
          ? { state: assignedFreshness.state, as_of: assignedFreshness.asOf }
          : null,
      },
      // why(invariant): beside the page, never in window_cost_usd or any other total.
      copilot_by_repository: copilotByRepository,
      copilot_surfaces: copilotSurfaces,
      untagged_pressure: untagged,
      page_freshness: {
        aggregate_minutes_ago: aggregateMinutes,
      },
      providerStates: providerStatesForWindow(
        { monthStr: win.monthStr, endIso: win.endIso },
        now,
      ),
      coverage,
    }
  }, { isolationLevel: 'repeatable read' })
})
