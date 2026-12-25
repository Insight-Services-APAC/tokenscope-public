import { sql as sqlRaw } from 'drizzle-orm'
import { ONE_PROJECT_PAGE, type SpendWindow } from '../usage/complete-spend'
import {
  archivedThroughOnce,
  defaultProjectMoney,
  moveDefaultPlaced,
  spendByTool,
  spendByToolBasis,
  spendCube,
  spendDaily,
  leavesOutUnpriced,
  type CubeNames,
  type SpendQuery,
} from '../usage/spend'
import { resolveProjectOwnGate } from '../usage/rollup-gate'
import { REFRESH_DAYS } from '../workers/usage-rollup'
import {
  fetchProjectBudgetHistory,
  fetchProjectFrameBudget,
  fetchProjectOlderSpend,
  fetchProjectOutlookFacts,
  type ProjectOutlookFactsRow,
} from '../usage/project-outlook-reads'
import { listPendingBudgetRequests } from './budget-requests'
import { OUTLOOK_DENSE_DAYS, buildOutlook, dayDiff, closedMonthFrame, resolveOutlookFrame, resolveRangeFrame, type OutlookFrame, type OutlookWindow } from './outlook'
import { toolModelsOf } from '../usage/me-usage-spend'
import { timePhase } from '../observability/request-timing'
import { shiftUtcDay, utcMonthEnd } from '../../shared/reports/clock'
import { codexLowerBoundUsd } from '../../shared/usage/openai-surface'
import { personalBudgetShare } from './personal-share'
import { m365IncompleteNoteOf } from '../../shared/usage/microsoft-surface'
import { agentCostOn } from '../agent-cost/config'
import { loadPartMapping } from '../agent-cost/part-mapping'
import { fetchProjectAgentCost, toProjectAgentSection } from '../agent-cost/project-agent-cost'
import { agentCheckWindow, dropDeliveryGap } from '../agent-cost/project-agent-totals'
import { agentIncompleteWords, combinedIncompleteNote } from '../../shared/agent-cost/incomplete-words'
import type { ProjectOutlookResponse } from '../../shared/schemas/project-outlook'
import type { ProjectToolModels } from '../../shared/usage/by-tool'
import type { batchedReads } from '../db/batched-reads'

type Reads = ReturnType<typeof batchedReads>

export interface OutlookClock {
  now: string
  today: string
  settledThrough: string
}

export interface OutlookProject {
  id: string
  code: string
  display_name: string
  region_id: string
}

const dayTotals = (rows: readonly { dims: { day?: string | null }; usd: number }[]): Map<string, number> => {
  const out = new Map<string, number>()
  for (const r of rows) out.set(r.dims.day!, (out.get(r.dims.day!) ?? 0) + r.usd)
  return out
}

async function fetchFirstAgentCostDay(tx: Reads, projectId: string, settledThrough: string): Promise<string | null> {
  const rows = [
    ...(await tx.execute<{ day: string | null }>(sqlRaw`
      SELECT min(c.day)::text AS day
        FROM agent_project_link l
        JOIN agent_cost_day c ON c.agent_id = l.agent_id
         AND c.day BETWEEN l.from_day AND least(coalesce(l.to_day, ${settledThrough}::date), ${settledThrough}::date)
       WHERE l.project_id = ${projectId}::uuid
    `)),
  ]
  return rows[0]?.day ?? null
}

// why(invariant): a link can start before the project was created or had any spend of its own, so the frame of a project with an end date starts at the earliest agent cost day too, or those days would drop out of the total; with the source off, or on a month frame, no statement runs and the frame is what it was.
async function liveFrame(tx: Reads, projectId: string, facts: ProjectOutlookFactsRow, clock: OutlookClock): Promise<OutlookFrame> {
  const firstAgentDay = agentCostOn() && facts.endDay !== null ? await timePhase('mpo-agent-first', () => fetchFirstAgentCostDay(tx, projectId, clock.settledThrough)) : null
  const startsAtAgent = firstAgentDay && (!facts.firstSpendDay || firstAgentDay < facts.firstSpendDay)
  return resolveOutlookFrame(startsAtAgent ? { ...facts, firstSpendDay: firstAgentDay } : facts, clock.today)
}

// why(invariant): the models behind the outlook's tools are read over the outlook's own frame, so a tool and its models answer for the same days.
export async function loadProjectToolModels(tx: Reads, projectId: string, clock: OutlookClock, outlookWindow: OutlookWindow): Promise<ProjectToolModels> {
  const frame = outlookWindow.closedMonth
    ? closedMonthFrame(outlookWindow.closedMonth)
    : await liveFrame(tx, projectId, await fetchProjectOutlookFacts(tx, projectId, clock.now), clock)
  const window: SpendWindow = { startIso: `${frame.from}T00:00:00.000Z`, endIso: `${shiftUtcDay(frame.through, 1)}T00:00:00.000Z` }
  const own = await resolveProjectOwnGate(tx, clock.now, projectId, [window.startIso])
  const read = await spendByTool(tx, {
    scope: { projectIds: [projectId], read: { ...ONE_PROJECT_PAGE, own } },
    window,
    clock,
    archivedThrough: archivedThroughOnce(tx),
  })
  return { from: frame.from, to: frame.through, tools: toolModelsOf(read) }
}

export async function loadProjectOutlook(
  tx: Reads,
  project: OutlookProject,
  clock: OutlookClock,
  decider: ((tx: Reads, projectId: string) => Promise<boolean>) | null,
  range: { from: string; to: string } | null = null,
  outlookWindow: OutlookWindow = { closedMonth: null, range: false },
  // why(rbac): who the cube names; left out, nobody.
  names?: CubeNames,
): Promise<ProjectOutlookResponse> {
  const projectId = project.id
  const closedMonth = outlookWindow.closedMonth
  const [canDecide, facts] = await Promise.all([
    decider && !closedMonth ? decider(tx, projectId) : Promise.resolve(false),
    timePhase('mpo-facts', () => fetchProjectOutlookFacts(tx, projectId, clock.now)),
  ])
  // why(invariant): a statement over chosen dates is the project frame bounded by those dates, so its figures are the close-out's for the same range; the caller has already kept the range inside the settled days.
  const frame = closedMonth ? closedMonthFrame(closedMonth) : range ? resolveRangeFrame(range.from, range.to) : await liveFrame(tx, projectId, facts, clock)
  const horizonDay = shiftUtcDay(clock.today, -REFRESH_DAYS)
  const recentFrom = frame.from < horizonDay ? horizonDay : frame.from
  const afterThrough = shiftUtcDay(frame.through, 1)
  const hasRecent = recentFrom < afterThrough
  const window: SpendWindow = { startIso: `${recentFrom}T00:00:00.000Z`, endIso: `${afterThrough}T00:00:00.000Z` }
  const olderBefore = hasRecent ? recentFrom : afterThrough
  const denseFrom = shiftUtcDay(clock.today, -OUTLOOK_DENSE_DAYS)
  // why(invariant): every frame, a month included, reads the allocations that overlap its UTC months, so a baseline that starts or a top-up that ends mid-month counts for that whole month.
  const budgetSpan = { fromDay: frame.from, toDay: frame.to }

  // why(invariant): the month before the frame's month, or before today's for a project frame; a range statement states none.
  const lastOfPrior = shiftUtcDay(`${(closedMonth ?? clock.today).slice(0, 7)}-01`, -1)
  const priorMonth = lastOfPrior.slice(0, 7)
  const existed = !range && [facts.createdDay, facts.firstSpendDay].some((d) => d !== null && d <= lastOfPrior)
  // why(perf): a month frame reads the month before in the cube's own statement; a project frame already covers it.
  const priorFrom = existed && frame.kind === 'month' ? `${priorMonth}-01` : null
  // why(invariant): the month before is read with the frame's gate, so the gate proves both; days past the sweep horizon come from the rollup as the older read's do.
  const provenFrom = priorFrom && priorFrom > horizonDay ? priorFrom : horizonDay
  const own = hasRecent
    ? await timePhase('mpo-gate', () => resolveProjectOwnGate(tx, clock.now, projectId, [window.startIso, ...(priorFrom ? [`${provenFrom}T00:00:00.000Z`] : [])]))
    : null
  const page = { ...ONE_PROJECT_PAGE, own }
  const none = Promise.resolve(null)
  const archivedThrough = archivedThroughOnce(tx)
  const spendQuery = (w: SpendWindow): SpendQuery => ({ scope: { projectIds: [projectId], read: page }, window: w, clock, archivedThrough })
  const cubeStart = priorFrom ?? frame.from
  // why(perf): the cube covers the whole frame, its older days from the rollup as the older read's are: the floor below which the rows come from the rollup is raised to the first recent day.
  const cubeWindow: SpendWindow = { startIso: `${cubeStart}T00:00:00.000Z`, endIso: window.endIso }
  const rolledBelow = (day: string) => (own?.archiveFloor && own.archiveFloor > day ? own.archiveFloor : day)
  const cubeOwn = frame.from < olderBefore
    ? {
        settledThrough: clock.settledThrough,
        todayUtc: clock.today,
        members: [],
        ...own,
        spanStart: cubeStart,
        archiveFloor: rolledBelow(olderBefore),
      }
    : own && priorFrom && own.spanStart <= provenFrom
      ? { ...own, spanStart: priorFrom, archiveFloor: priorFrom < horizonDay ? rolledBelow(horizonDay) : own.archiveFloor }
      : own
  // why(perf): a long frame is read by month, so a project's life stays a small answer; its chart's days then keep their own reads.
  const cubeByDay = dayDiff(frame.from, frame.through) < OUTLOOK_DENSE_DAYS
  // why(invariant): the older months come from the daily rollup in one statement, where a day the person's default placed is the default's.
  const olderRead = async () => {
    const olderQuery = spendQuery({ startIso: `${frame.from}T00:00:00.000Z`, endIso: `${olderBefore}T00:00:00.000Z` })
    const [o, placed] = await Promise.all([
      fetchProjectOlderSpend(tx, projectId, frame.from, olderBefore, denseFrom),
      defaultProjectMoney(tx, olderQuery),
    ])
    return { ...o, tools: moveDefaultPlaced(o.tools, placed) }
  }
  const agentWin = agentCheckWindow(frame.from, frame.through, clock.settledThrough)
  // why(rbac): a part is read only for people the cube may name, and only a manager or decider gets anyone's but their own.
  const viewer = frame.kind === 'month' && !closedMonth && !range ? names?.viewer : null
  const [recentDaily, recentTools, cubeRead, older, frameBudget, budgetHistory, pending, agentRead, priorAgents, shares] = await Promise.all([
    hasRecent && !cubeByDay
      ? timePhase('mpo-daily', async () => {
          const rows = (await spendDaily(tx, spendQuery(window))).rows
          return { totals: dayTotals(rows), lowerBound: rows.some(leavesOutUnpriced) }
        })
      : none,
    hasRecent ? timePhase('mpo-tools', () => spendByToolBasis(tx, spendQuery(window))) : none,
    timePhase('mpo-cube', () => spendCube(
      tx,
      { scope: { projectIds: [projectId], read: { ...ONE_PROJECT_PAGE, own: cubeOwn } }, window: cubeWindow, clock, archivedThrough },
      { axis: cubeByDay ? 'day' : 'month', names, from: frame.from },
    )),
    frame.from < olderBefore ? timePhase('mpo-older', olderRead) : none,
    timePhase('mpo-budgets', () => fetchProjectFrameBudget(tx, projectId, budgetSpan, clock.now)),
    timePhase('mpo-budget-changes', () => fetchProjectBudgetHistory(tx, projectId, frame)),
    canDecide ? timePhase('mpo-requests', () => listPendingBudgetRequests(tx as never, projectId)) : none,
    // why(invariant): with the source off no agent query runs and the response is what it was before the feature.
    agentCostOn() ? timePhase('mpo-agents', () => fetchProjectAgentCost(tx, projectId, frame.from, agentWin.toDay, clock.settledThrough, frame.through)) : none,
    agentCostOn() && priorFrom ? timePhase('mpo-agents-before', () => fetchProjectAgentCost(tx, projectId, priorFrom, lastOfPrior, clock.settledThrough, lastOfPrior)) : none,
    viewer ? timePhase('mpo-parts', () => readPersonParts(tx, projectId, clock, canDecide ? null : viewer)) : none,
  ])
  const agentIncomplete = agentRead ? dropDeliveryGap(agentRead.incomplete, agentWin.skipDelivery) : []
  const agentSection = agentRead && agentRead.agents.length > 0 ? toProjectAgentSection({ ...agentRead, incomplete: agentIncomplete }) : null
  const mapping = agentSection ? await timePhase('mpo-mapping', () => loadPartMapping(tx, project.region_id)) : []

  const { cube } = cubeRead
  const daily = new Map(cubeByDay ? [] : (older?.daily ?? []))
  for (const [d, v] of recentDaily?.totals ?? []) daily.set(d, (daily.get(d) ?? 0) + v)
  const kinds = new Map<number, { activity: string | null; costUsd: number; unpriced?: boolean }>()
  for (const [point, , , , kind, , usd] of cube.cells) {
    if (cubeByDay) daily.set(cube.points[point]!, (daily.get(cube.points[point]!) ?? 0) + usd)
    const cur = kinds.get(kind) ?? { activity: cube.kinds[kind]?.label ?? null, costUsd: 0, ...(cubeRead.unpricedKinds.has(kind) ? { unpriced: true } : {}) }
    cur.costUsd += usd
    kinds.set(kind, cur)
  }
  const tools = new Map<string, { tool: string; basis: string; costUsd: number; unpriced?: boolean }>()
  for (const t of [...(older?.tools ?? []), ...(recentTools?.rows ?? [])]) {
    const cur = tools.get(`${t.tool}|${t.basis}`) ?? { tool: t.tool, basis: t.basis, costUsd: 0 }
    cur.costUsd += t.costUsd
    if (t.unpriced) cur.unpriced = true
    tools.set(`${t.tool}|${t.basis}`, cur)
  }
  const m365Note = m365IncompleteNoteOf(older?.unpricedMonths, recentTools?.unpricedMonths)
  const outlook = buildOutlook({
    project: { id: projectId, code: project.code, display_name: project.display_name },
    facts,
    frame,
    today: clock.today,
    settledThrough: clock.settledThrough,
    reads: {
      daily,
      budgetUsd: frameBudget.budgetUsd,
      approvalMonths: frameBudget.approvalMonths,
      budgetHistory,
      denseFrom,
      kinds: [...kinds.values()].sort((a, b) => b.costUsd - a.costUsd),
      tools: [...tools.values()],
      // why(invariant): any dollar gap, a Microsoft unpriced month included, withholds status and forecast (rule D11); the note is the one Summary shows.
      dollarsIncomplete: agentIncomplete.length > 0 ? combinedIncompleteNote(m365Note, agentIncomplete) : m365Note,
      agentIncomplete: agentIncomplete.length > 0,
      lowerBound: cubeByDay ? cubeRead.leftOutPrice : recentDaily?.lowerBound === true || older?.lowerBound === true,
      ...(agentIncomplete.length > 0 ? { incompleteReasons: [...(m365Note ? [m365Note] : []), ...agentIncompleteWords(agentIncomplete)] } : {}),
      ...(agentSection
        ? {
            agent: {
              runUsd: agentSection.days.reduce((n, d) => n + d.costUsd, 0),
              linked: agentSection.agents.length,
              mapping,
              daily: new Map(agentSection.days.map((d) => [d.day, d.costUsd])),
              deliveredThrough: agentSection.deliveredThrough,
              firstTaggedDay: agentSection.firstTaggedDay,
              stillFilling: agentRead?.stillFillingDays ?? [],
            },
          }
        : {}),
    },
    pending,
    rangeNote: outlookWindow.range,
  })
  const listed = new Set(cube.people.map((p) => p.key))
  let priorMonthTotal: ProjectOutlookResponse['previous_month'] = null
  if (existed) {
    let usd = cubeRead.before.usd
    let atLeast = cubeRead.before.unpriced
    if (priorFrom) {
      const agents = priorAgents ? toProjectAgentSection(priorAgents) : null
      usd += agents?.days.reduce((n, d) => n + d.costUsd, 0) ?? 0
      atLeast ||= (priorAgents?.incomplete.length ?? 0) > 0
    } else {
      cube.points.forEach((point, i) => {
        if (point.startsWith(priorMonth) && cubeRead.unpricedPoints.has(i)) atLeast = true
      })
      for (const c of cube.cells) if (cube.points[c[0]]!.startsWith(priorMonth)) usd += c[6]
      for (const d of agentSection?.days ?? []) if (d.day.startsWith(priorMonth)) usd += d.costUsd
      atLeast ||= agentIncomplete.length > 0
    }
    priorMonthTotal = { month: priorMonth, usd: (atLeast ? codexLowerBoundUsd(usd) : usd).toFixed(2), at_least: atLeast }
  }
  return { ...outlook, cube, person_parts: (shares ?? []).filter((s) => listed.has(s.person)), previous_month: priorMonthTotal }
}

async function readPersonParts(tx: Reads, projectId: string, clock: OutlookClock, only: string | null): Promise<ProjectOutlookResponse['person_parts']> {
  const monthStartIso = `${clock.today.slice(0, 7)}-01T00:00:00.000Z`
  const monthEndIso = `${shiftUtcDay(utcMonthEnd(clock.today), 1)}T00:00:00.000Z`
  const share = personalBudgetShare({ projectId: sqlRaw`${projectId}::uuid`, teammateId: sqlRaw`mate.teammate_id`, nowIso: clock.now, monthStartIso, monthEndIso })
  const rows = await tx.execute<{ person: string; usd: string }>(sqlRaw`
    SELECT mate.teammate_id::text AS person, bs.usd::text AS usd
      FROM (SELECT DISTINCT pa.teammate_id FROM project_assignment pa
             WHERE pa.project_id = ${projectId}::uuid AND pa.effective @> ${clock.now}::timestamptz
               ${only ? sqlRaw`AND pa.teammate_id = ${only}::uuid` : sqlRaw``}) mate
     CROSS JOIN LATERAL (${share}) bs
     WHERE bs.basis IN ('set', 'sole', 'even')`)
  return [...rows].map((r) => ({ person: r.person, part_usd: Number(r.usd).toFixed(2) }))
}

export const memberCanDecide =
  (teammateId: string, isAdmin: boolean, nowIso: string) =>
  async (tx: Reads, projectId: string): Promise<boolean> => {
    if (isAdmin) return true
    const rows = await tx.execute<{ role: string }>(sqlRaw`
      SELECT role FROM project_assignment
      WHERE project_id = ${projectId}::uuid AND teammate_id = ${teammateId}::uuid
        AND effective @> ${nowIso}::timestamptz
      LIMIT 1`)
    return [...rows][0]?.role === 'manager'
  }
