import { codexLowerBoundUsd } from '../../shared/usage/openai-surface'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { activeProjectPredicate } from '../db/project-predicates'
import { projectLastDaySql } from '../projects/end-date'
import type { ProjectCard } from '../../shared/schemas/usage'
import {
  fetchProjectAllocations,
  fetchProjectVelocities,
} from './consumption'
import {
  completeProjectDailySpend,
  completeProjectPeopleSplit,
  completeProjectSpend,
  type ProjectPeopleSplit,
  completeTeammateProjectSpend,
  pageTotalsFreshness,
  projectTotalUsd,
  projectTotalsBasis,
  projectTotalsFreshness,
  type ProjectAssignedFreshness,
} from '../usage/complete-spend'
import type { AssignedFreshness } from '../../shared/usage/assigned-freshness'
import { getUnallocatedSummary } from '../utils/me-queries'
import { timePhase } from '../observability/request-timing'
import { baseAllowanceUsd } from '../utils/base-allowance'
import { aggregateSetFreshness, worstFreshness } from './freshness'
import { calendarMonthWindow, monthToDateWindow } from '../utils/period'
import { shiftUtcDay, type ServerClock, utcDaysInMonth, utcMonthEnd } from '../../shared/reports/clock'
import { exhaustionDate } from './projections'
import { forecastEnd } from '../../shared/projects/forecast'
import { m365IncompleteNote } from '../../shared/usage/microsoft-surface'
import { combinedIncompleteNote } from '../../shared/agent-cost/incomplete-words'
import { agentFillingEstimateUsd } from '../agent-cost/project-agent-cost'
import { fetchAgentTotalsForProjects } from '../agent-cost/project-agent-totals'
import {
  GOV_VELOCITY_SPIKE_THRESHOLD,
  loadGovernanceSettingResolver,
} from '../utils/governance-settings'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export type ProjectCardsPeriod = 'current' | 'last'

interface MembershipRow extends Record<string, unknown> {
  id: string
  code: string
  display_name: string
  type: string
  wbs_code: string | null
  end_date: string | null
  last_day: string | null
  ended: boolean
  member_count: string
  region_id: string
  role: string
  manager_name: string | null
}

// why(invariant): My projects and the summary mail read the same cards through this one function, so the two can never show different figures for the same person.
export async function loadMyProjectCards(tx: Tx, args: { teammateId: string; clock: ServerClock; period: ProjectCardsPeriod }) {
  const { teammateId, clock, period } = args
  const now = new Date(clock.now)
  const isLast = period === 'last'
  // why(invariant): a card ends where its project page does, at the end of today, so the two state the same used and month end.
  const monthWindow = isLast
    ? calendarMonthWindow(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15)))
    : { startIso: monthToDateWindow(now).startIso, endIso: `${shiftUtcDay(clock.today, 1)}T00:00:00.000Z` }
  const firstDay = monthWindow.startIso.slice(0, 10)
  const lastDay = new Date(Date.parse(monthWindow.endIso) - 1).toISOString().slice(0, 10)
  const agentThrough = lastDay < clock.today ? lastDay : clock.today
  const periodInfo = {
    kind: period,
    month: firstDay.slice(0, 7),
    last_day: utcMonthEnd(firstDay),
    days_in_month: utcDaysInMonth(firstDay),
  }

  const memberships = await tx.execute<MembershipRow>(sql`
    SELECT p.id::text AS id, p.code, p.display_name, p.type, p.wbs_code,
           p.end_date::text AS end_date,
           ${projectLastDaySql(sql`p.end_date`)}::text AS last_day,
           p.region_id::text AS region_id,
           pa.role,
           (SELECT mt.display_name FROM project_assignment pm
              JOIN teammate mt ON mt.id = pm.teammate_id
             WHERE pm.project_id = p.id AND pm.role = 'manager' AND pm.effective @> now()
             ORDER BY mt.display_name NULLS LAST, mt.id LIMIT 1) AS manager_name,
           (NOT ${activeProjectPredicate('p')}) AS ended,
           (SELECT COUNT(DISTINCT pa2.teammate_id) FROM project_assignment pa2
             WHERE pa2.project_id = p.id AND pa2.effective @> now())::text AS member_count
    FROM project p
    JOIN project_assignment pa ON pa.project_id = p.id
    WHERE pa.teammate_id = ${teammateId}::uuid
      AND pa.effective @> now()
    ORDER BY p.code
  `)

  const memberProjects = [...memberships]
  if (memberProjects.length === 0) {
    return {
      projects: [],
      total: 0,
      period: periodInfo,
      untagged_usd: isLast ? null : '0.00',
      totals_freshness: null,
      page_freshness: {
        aggregate_minutes_ago: null,
        projects_never_rolled_up: 0,
        worst_minutes_ago: null,
      },
    }
  }

  const thresholdFor = await loadGovernanceSettingResolver(tx, GOV_VELOCITY_SPIKE_THRESHOLD)

  const projectIds = memberProjects.map((m) => m.id)
  const rollup = await timePhase('p-basis', () => projectTotalsBasis(tx, now.toISOString(), monthWindow))
  const allowanceUsd = isLast ? 0 : await baseAllowanceUsd(tx)
  const [spendByProject, sparkByProject, mineByProject, splitByProject, unallocated, totalsFresh, agentTotals] = await Promise.all([
    timePhase('p-spend', () => completeProjectSpend(tx, monthWindow, { projectIds, rollup })),
    timePhase('p-spark', () => completeProjectDailySpend(tx, monthWindow, { projectIds, rollup })),
    timePhase('p-mine', () => completeTeammateProjectSpend(tx, teammateId, monthWindow, rollup)),
    timePhase('p-split', () => completeProjectPeopleSplit(tx, teammateId, monthWindow, { projectIds, rollup })),
    isLast
      ? null
      : timePhase('p-unallocated', () =>
          getUnallocatedSummary(tx, teammateId, monthWindow.startIso, allowanceUsd, monthToDateWindow(now).endIso),
        ),
    rollup
      ? timePhase('p-fresh', () => projectTotalsFreshness(tx, projectIds, monthWindow))
      : Promise.resolve(new Map<string, ProjectAssignedFreshness>()),
    timePhase('p-agents', () =>
      fetchAgentTotalsForProjects(tx, projectIds, firstDay, agentThrough, clock.settledThrough),
    ),
  ])
  const wire = (f: ProjectAssignedFreshness): AssignedFreshness => ({ state: f.state, as_of: f.asOf })
  const pageFresh = pageTotalsFreshness(totalsFresh.values())
  const untaggedUsd = unallocated ? Number(unallocated.unallocated.untagged_cost_usd) : null

  const regionOf = new Map(memberProjects.map((m) => [m.id, m.region_id]))
  const [budgets, velocities] = await Promise.all([
    timePhase('p-budgets', () => fetchProjectAllocations(tx, projectIds, monthWindow)),
    timePhase('p-velocity', () =>
      fetchProjectVelocities(tx, projectIds, (id) => thresholdFor(regionOf.get(id)!), clock.settledThrough),
    ),
  ])

  const aggFresh = await aggregateSetFreshness(
    tx,
    'project',
    memberProjects.map((m) => m.id),
  )

  const cards: ProjectCard[] = memberProjects.map((m) => {
    const spend = spendByProject.get(m.id)
    const agents = agentTotals.get(m.id)
    const lowerBound = spend?.unpricedLeftOut === true
    // why(invariant): Microsoft credits with no price make the total a floor too, so it is rounded down the same way.
    const floor = lowerBound || (spend?.m365?.unpricedMonths.length ?? 0) > 0
    const mtd = projectTotalUsd({ costUsd: spend?.costUsd ?? 0, ...(floor ? { unpricedLeftOut: true as const } : {}) }, agents?.costUsd ?? 0)
    // why(invariant): the two newest agent days are not delivered yet and are not incomplete by design, so the pace estimates them as the outlook does (agentFillingEstimateUsd) instead of dividing part of the agents' cost by every elapsed day.
    const fillingUsd = agents
      ? agentFillingEstimateUsd({
          daily: agents.daily,
          stillFilling: agents.stillFillingDays,
          deliveredThrough: agents.deliveredThrough,
          firstTaggedDay: agents.firstTaggedDay,
          frameFrom: firstDay,
          frameThrough: agentThrough,
          settledDay: shiftUtcDay(clock.today, -1),
        })
      : 0
    // why(invariant): these three ride the card only when they say something (agent total incomplete, days still filling, an estimate above zero), so with the source off the response is byte-identical; the data is already in the one agent read.
    const agentIncomplete = (agents?.incomplete.length ?? 0) > 0
    const fillingDays = (agents?.stillFillingDays ?? []).filter((d) => d >= firstDay && d <= agentThrough)
    const incomplete = combinedIncompleteNote(m365IncompleteNote(spend?.m365?.unpricedMonths), agents?.incomplete ?? [])
    // why(invariant): the project page's own forecast over this month, and nothing where that page states none.
    const forecast = isLast || incomplete || lowerBound || m.ended
      ? null
      : forecastEnd({
          from: firstDay,
          through: agentThrough,
          daysTotal: periodInfo.days_in_month,
          settledDays: Number(agentThrough.slice(8)) - 1,
          used: mtd,
          people: new Map((sparkByProject.get(m.id) ?? []).map((d) => [d.day, d.costUsd])),
          agent: agents ? { daily: agents.daily, deliveredThrough: agents.deliveredThrough, firstTaggedDay: agents.firstTaggedDay, stillFilling: agents.stillFillingDays } : null,
        })
    const allocation = budgets.get(m.id) ?? 0
    const velocity = velocities.get(m.id)!
    return {
      id: m.id,
      code: m.code,
      display_name: m.display_name,
      type: m.type,
      role: m.role === 'manager' ? 'manager' : 'member',
      manager_name: m.manager_name,
      wbs_code: m.wbs_code,
      end_date: m.end_date,
      last_day: m.last_day,
      ended: m.ended,
      ended_before_period: m.ended && (!isLast || m.last_day === null || m.last_day < firstDay),
      member_count: Number(m.member_count),
      mtd_cost_usd: mtd.toFixed(2),
      ...(incomplete ? { dollars_incomplete: incomplete } : {}),
      ...(lowerBound ? { lower_bound: true as const } : {}),
      ...(agentIncomplete ? { agent_incomplete: true } : {}),
      ...(fillingUsd > 0 ? { filling_estimate_usd: fillingUsd.toFixed(2) } : {}),
      ...(fillingDays.length > 0 ? { agent_still_filling: fillingDays } : {}),
      assigned_usd: (spend?.assignedUsd ?? 0).toFixed(2),
      assigned_people: spend?.assignedPeople ?? 0,
      allocation_usd: allocation.toFixed(2),
      utilisation: allocation > 0 && !incomplete ? Number((mtd / allocation).toFixed(4)) : null,
      projected_exhaustion_date: isLast || incomplete || lowerBound ? null : exhaustionDate(mtd + fillingUsd, allocation, now),
      velocity,
      forecast_end_usd: forecast === null ? null : forecast.toFixed(2),
      people_split: splitOf(splitByProject.get(m.id), floor),
      mine_mtd_usd: partOf(mineByProject.get(m.id) ?? 0, floor),
      spark: sparkOf(sparkByProject.get(m.id) ?? [], agents?.daily),
      ...(() => {
        const f = totalsFresh.get(m.id)
        return f && f.state !== 'current' ? { totals_freshness: wire(f) } : {}
      })(),
    }
  })

  return {
    projects: cards,
    total: cards.length,
    period: periodInfo,
    untagged_usd: untaggedUsd === null ? null : untaggedUsd.toFixed(2),
    totals_freshness: pageFresh ? wire(pageFresh) : null,
    page_freshness: {
      aggregate_minutes_ago: aggFresh.stalestMinutes,
      projects_never_rolled_up: aggFresh.neverRefreshed,
      worst_minutes_ago: worstFreshness([aggFresh.stalestMinutes]),
    },
  }
}

const partOf = (usd: number, floor: boolean): string => (floor ? codexLowerBoundUsd(usd) : usd).toFixed(2)

function splitOf(s: ProjectPeopleSplit | undefined, floor: boolean): ProjectCard['people_split'] {
  if (!s) return { others_usd: [], top: null, more: 0 }
  return { others_usd: s.othersUsd.map((n) => partOf(n, floor)), top: s.top ? { name: s.top.name, usd: partOf(s.top.usd, floor) } : null, more: s.people - 1 }
}

// why(invariant): the sparkline foots to the card total, so it carries the agents' run cost on the days it was incurred whenever the total does.
function sparkOf(
  people: readonly { day: string; costUsd: number }[],
  agentDaily: ReadonlyMap<string, number> | undefined,
): { day: string; cost_usd: string }[] {
  if (!agentDaily || agentDaily.size === 0) return people.map((d) => ({ day: d.day, cost_usd: d.costUsd.toFixed(2) }))
  const byDay = new Map(people.map((d) => [d.day, d.costUsd]))
  for (const [day, usd] of agentDaily) byDay.set(day, (byDay.get(day) ?? 0) + usd)
  // why(invariant): with agent cost merged the days keep 4 decimals (the export's own precision), so a small steady agent spend still draws a line; the card total stays at cents.
  return [...byDay].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, usd]) => ({ day, cost_usd: usd.toFixed(4) }))
}
