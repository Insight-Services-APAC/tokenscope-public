import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { activeProjectPredicate } from '../db/project-predicates'
import { projectLastDaySql } from '../projects/end-date'
import type { ProjectCard } from '../../shared/schemas/usage'
import {
  fetchProjectAllocation,
  fetchProjectAllocations,
  fetchProjectVelocity,
} from './consumption'
import {
  completeProjectDailySpend,
  completeProjectSpend,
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
}

// why(invariant): My projects and the summary mail read the same cards through this one function, so the two can never show different figures for the same person.
export async function loadMyProjectCards(tx: Tx, args: { teammateId: string; clock: ServerClock; period: ProjectCardsPeriod }) {
  const { teammateId, clock, period } = args
  const now = new Date(clock.now)
  const isLast = period === 'last'
  const monthWindow = isLast
    ? calendarMonthWindow(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15)))
    : monthToDateWindow(now)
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
  const [spendByProject, sparkByProject, mineByProject, unallocated, totalsFresh, agentTotals] = await Promise.all([
    timePhase('p-spend', () => completeProjectSpend(tx, monthWindow, { projectIds, rollup })),
    timePhase('p-spark', () => completeProjectDailySpend(tx, monthWindow, { projectIds, rollup })),
    timePhase('p-mine', () => completeTeammateProjectSpend(tx, teammateId, monthWindow, rollup)),
    isLast
      ? null
      : timePhase('p-unallocated', () =>
          getUnallocatedSummary(tx, teammateId, monthWindow.startIso, allowanceUsd, monthWindow.endIso),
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

  const lastMonthBudgets = isLast
    ? await fetchProjectAllocations(tx, projectIds, monthWindow)
    : null

  const aggFresh = await aggregateSetFreshness(
    tx,
    'project',
    memberProjects.map((m) => m.id),
  )

  const cards: ProjectCard[] = await Promise.all(
    memberProjects.map(async (m) => {
      const spend = spendByProject.get(m.id)
      const agents = agentTotals.get(m.id)
      const mtd = projectTotalUsd(spend, agents?.costUsd ?? 0)
      const lowerBound = spend?.unpricedLeftOut === true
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
      const [allocation, velocity] = await Promise.all([
        lastMonthBudgets ? Promise.resolve(lastMonthBudgets.get(m.id) ?? 0) : fetchProjectAllocation(tx, m.id, monthWindow),
        fetchProjectVelocity(tx, m.id, thresholdFor(m.region_id), clock.settledThrough),
      ])
      return {
        id: m.id,
        code: m.code,
        display_name: m.display_name,
        type: m.type,
        wbs_code: m.wbs_code,
        end_date: m.end_date,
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
        mine_mtd_usd: (mineByProject.get(m.id) ?? 0).toFixed(2),
        spark: sparkOf(sparkByProject.get(m.id) ?? [], agents?.daily),
        ...(() => {
          const f = totalsFresh.get(m.id)
          return f && f.state !== 'current' ? { totals_freshness: wire(f) } : {}
        })(),
      }
    }),
  )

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
