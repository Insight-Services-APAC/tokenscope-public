import { shiftUtcDay, utcMonthEnd } from '../../shared/reports/clock'
import { historiesAt, replayBudget, type BudgetState, type PoolAllocationHistory } from './budget-replay'
import { resolveReportWindow } from '../reporting/params'
import { centsUsd, partCents, toCents } from '../usage/spend/cents'
import { formatMonthWords } from '../../shared/format/month-words'
import { githubSurfaceAdapter } from '../../shared/usage/github-surface'
import { M365_COPILOT_TOOL, MICROSOFT_LANE_LABEL } from '../../shared/usage/microsoft-surface'
import { toolLabel } from '../../shared/usage/surface'
import { AI_TOOL_LABEL, aiToolClassOf } from '../../shared/usage/me-ai-budget'
import { codexLowerBoundPct, codexLowerBoundUsd } from '../../shared/usage/openai-surface'
import {
  OUTLOOK_BASES,
  OUTLOOK_BASIS_LABEL,
  OUTLOOK_NO_KIND_LABEL,
  type OutlookBasis,
  type OutlookChart,
  type OutlookBudgetChange,
  type OutlookKindRow,
  type OutlookToolRow,
  type BudgetRequestPrefill,
  type ProjectOutlookResponse,
} from '../../shared/schemas/project-outlook'
import type { BudgetRequestRow } from '../../shared/schemas/project-budget'
import { COST_PART_LABEL, type CostPartRow } from '../../shared/agent-cost/parts'
import { partOfKind, type AgentPartMappingRow } from '../../shared/agent-cost/types'

const DAY_MS = 86_400_000
const PACE_DAYS = 14
const MAX_TABLE_ROWS = 60
export const OUTLOOK_DENSE_DAYS = 92

export interface OutlookFrame {
  kind: 'project' | 'month'
  from: string
  to: string
  through: string
  months: string[]
  closedMonth?: string
}

export interface OutlookFacts {
  createdDay: string
  endDay: string | null
  firstSpendDay: string | null
  ended: boolean
}

export interface OutlookReads {
  daily: ReadonlyMap<string, number>
  budgetUsd: number
  budgetHistory?: readonly PoolAllocationHistory[]
  denseFrom?: string
  kinds: readonly { activity: string | null; costUsd: number; unpriced?: boolean }[]
  tools: readonly { tool: string; basis: string; costUsd: number; unpriced?: boolean }[]
  dollarsIncomplete: string | null
  agentIncomplete?: boolean
  incompleteReasons?: string[]
  // why(invariant): some of the spend had no price, so the total is a lower bound: stated as "at least", with no forecast.
  lowerBound?: boolean
  // why(invariant): an approved request becomes a top-up over the range of the baseline in force at approval, so it adds its amount only in the frame months that range overlaps; left out, the frame's own months (a baseline that covers the frame).
  approvalMonths?: number
  agent?: {
    runUsd: number
    linked: number
    mapping: readonly AgentPartMappingRow[]
    daily?: ReadonlyMap<string, number>
    deliveredThrough?: string | null
    firstTaggedDay?: string | null
    stillFilling?: readonly string[]
  }
}

const dayDiff = (a: string, b: string): number => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS)

const earlier = (a: string, b: string): string => (a <= b ? a : b)

function monthsBetween(from: string, to: string): string[] {
  const out: string[] = []
  let y = Number(from.slice(0, 4))
  let m = Number(from.slice(5, 7))
  const lastY = Number(to.slice(0, 4))
  const lastM = Number(to.slice(5, 7))
  while (y < lastY || (y === lastY && m <= lastM)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`)
    m += 1
    if (m === 13) {
      m = 1
      y += 1
    }
  }
  return out
}

// why(invariant): the start of a project is the earlier of its creation and its first day of spend; there is no start-date field.
export function resolveOutlookFrame(facts: OutlookFacts, today: string): OutlookFrame {
  if (facts.endDay === null) {
    const from = `${today.slice(0, 7)}-01`
    return { kind: 'month', from, to: utcMonthEnd(today), through: today, months: [today.slice(0, 7)] }
  }
  const start = facts.firstSpendDay ? earlier(facts.createdDay, facts.firstSpendDay) : facts.createdDay
  const to = facts.endDay < start ? start : facts.endDay
  return { kind: 'project', from: start, to, through: earlier(today, to), months: monthsBetween(start, to) }
}

export interface OutlookWindow {
  closedMonth: string | null
  range: boolean
}

// why(invariant): the outlook answers for the page's window only where one budget answer exists: a closed month is read whole against that month's budget; this month and a custom range keep the live frame, and a range says so.
export function outlookWindowOf(query: { month?: string | undefined; from?: string | undefined; to?: string | undefined }, today: string): OutlookWindow {
  const win = resolveReportWindow(query, { now: new Date(`${today}T00:00:00Z`) })
  if (!win.isMonth) return { closedMonth: null, range: true }
  return { closedMonth: win.monthStr !== null && win.monthStr < today.slice(0, 7) ? win.monthStr : null, range: false }
}

export function closedMonthFrame(month: string): OutlookFrame {
  const from = `${month}-01`
  const to = utcMonthEnd(from)
  return { kind: 'month', from, to, through: to, months: [month], closedMonth: month }
}

const MONTH_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

const monthName = (month: string): string => MONTH_LONG[Number(month.slice(5, 7)) - 1] ?? month

export function resolveRangeFrame(from: string, to: string): OutlookFrame {
  return { kind: 'project', from, to, through: to, months: monthsBetween(from, to) }
}

export function projectToolLabel(tool: string): string {
  if (tool === M365_COPILOT_TOOL) return MICROSOFT_LANE_LABEL
  const lane = githubSurfaceAdapter.lanes.find((l) => (l.tools as readonly string[]).includes(tool))
  if (lane?.id === 'copilot') return AI_TOOL_LABEL['github-copilot']
  return lane ? lane.label : toolLabel(tool)
}

export function basisOf(basis: string): OutlookBasis {
  if (basis === 'own-tag' || basis === 'before-basis') return 'tagged'
  if (basis === 'own-default') return 'default'
  if (basis === 'assigned') return 'assignment'
  return 'other'
}

const dayWords = (day: string, year = true): string =>
  formatMonthWords('en-US', { month: 'short', day: 'numeric', ...(year ? { year: 'numeric' } : {}), timeZone: 'UTC' }, new Date(`${day}T00:00:00Z`))

export function usdWords(n: number): string {
  const v = Math.abs(n) >= 100 ? Math.round(n) : Math.round(n * 100) / 100
  return `$${v.toLocaleString('en-US', { maximumFractionDigits: 2 })}`
}

const money = (n: number): string => n.toFixed(2)

// why(invariant): a lower bound is stated rounded down at the precision usdWords shows (whole dollars from $100, cents below), so the words never claim more than is known.
export const atLeastWords = (n: number): string => `at least ${usdWords(n >= 100 ? Math.floor(n) : codexLowerBoundUsd(n))}`

// why(invariant): with under one known cent, "at least $0" and "at least 0%" would read as a figure, so the spend is said not to be known, as the Codex card says Unknown.
export const incompleteUnknownSentence = (name: string, when: string, leftOut: string): string => `${name}'s AI spend ${when} is not known yet. The total is incomplete, so ${leftOut}.`

export function unknownSpendSentence(name: string, when: string, budgetUsd: number): string {
  return `${name}'s AI spend ${when} is not known yet: it has usage with no price. ${budgetUsd > 0 ? `Its AI budget for that time is ${usdWords(budgetUsd)}.` : 'No AI budget is set for that time.'}`
}

function requestsClause(count: number): string {
  return count === 1 ? '1 request waits for you.' : `${count} requests wait for you.`
}

function incompleteSentenceOf(name: string, sinceLabel: string, used: number, waiting: number, ended: boolean): string {
  const leftOut = 'no budget status or forecast is shown'
  const parts = [codexLowerBoundUsd(used) === 0 ? incompleteUnknownSentence(name, sinceLabel, leftOut) : `${name} has spent ${atLeastWords(used)} ${sinceLabel}. The total is incomplete, so ${leftOut}.`]
  if (waiting > 0 && !ended) parts.push(requestsClause(waiting))
  return parts.join(' ')
}

function sentenceOf(a: {
  name: string
  frame: OutlookFrame
  ended: boolean
  used: number
  budget: number
  usedPct: number | null
  timeGonePct: number
  forecast: number | null
  waiting: number
  sinceLabel: string
  endLabel: string
  atLeast: boolean
}): string {
  const { name, frame, used, budget } = a
  const parts: string[] = []
  const usedW = a.atLeast ? atLeastWords(used) : usdWords(used)
  const pct = `${a.atLeast ? 'at least ' : ''}${a.usedPct}%`
  if (frame.closedMonth) {
    const month = monthName(frame.closedMonth)
    parts.push(
      budget > 0
        ? `${name} used ${pct} of ${month}'s AI budget (${usedW} of ${usdWords(budget)}).`
        : `${name} spent ${usedW} ${a.sinceLabel}. No AI budget was set for it.`,
    )
  } else if (!(budget > 0)) {
    parts.push(
      frame.kind === 'month'
        ? `${name} has spent ${usedW} this month. No AI budget is set for it.`
        : `${name} has spent ${usedW} ${a.sinceLabel}. No AI budget is set for it.`,
    )
  } else if (a.ended) {
    parts.push(`${name} ended on ${a.endLabel} having used ${pct} of its AI budget (${usedW} of ${usdWords(budget)}).`)
  } else if (frame.kind === 'month') {
    parts.push(`${name} has used ${pct} of this month's AI budget with ${a.timeGonePct}% of the month gone.`)
    if (a.forecast !== null) {
      parts.push(
        a.forecast > budget
          ? `At this pace the month ends at ${usdWords(a.forecast)}, ${usdWords(a.forecast - budget)} over the ${usdWords(budget)} budget.`
          : `At this pace the month ends at ${usdWords(a.forecast)} of ${usdWords(budget)}.`,
      )
    }
  } else {
    parts.push(`${name} has used ${pct} of its AI budget with ${a.timeGonePct}% of its time gone.`)
    if (a.forecast !== null) {
      parts.push(
        a.forecast > budget
          ? `At this pace it ends at ${usdWords(a.forecast)}, ${usdWords(a.forecast - budget)} over the ${usdWords(budget)} budget.`
          : `At this pace it ends at ${usdWords(a.forecast)} of ${usdWords(budget)}.`,
      )
    }
  }
  if (a.waiting > 0 && !a.ended) parts.push(requestsClause(a.waiting))
  return parts.join(' ')
}

export function buildOutlook(args: {
  project: { id: string; code: string; display_name: string }
  facts: OutlookFacts
  frame: OutlookFrame
  today: string
  settledThrough: string
  reads: OutlookReads
  pending: BudgetRequestRow[] | null
  rangeNote?: boolean
}): ProjectOutlookResponse {
  const { frame, reads, today, facts, pending } = args
  const name = args.project.display_name || args.project.code
  const closedMonth = frame.closedMonth ?? null
  const daysTotal = dayDiff(frame.from, frame.to) + 1
  const daysGone = Math.max(0, dayDiff(frame.from, frame.through) + 1)
  const todayInFrame = frame.through === today
  const settledDays = todayInFrame ? daysGone - 1 : daysGone

  const budget = reads.budgetUsd
  const hasBudget = budget > 0
  // why(invariant): rule D11, the same gate Summary and the budget-alert worker apply: any known gap in the dollars (an unpriced Microsoft 365 month or an agent run cost gap) states no budget status, forecast or verdict.
  const incomplete = !!reads.agentIncomplete || !!reads.dollarsIncomplete
  const lowerBound = !incomplete && !!reads.lowerBound
  const floored = (n: number): number => (incomplete || lowerBound ? codexLowerBoundUsd(n) : n)

  const agentDaily = reads.agent?.daily ?? new Map<string, number>()
  const stillFilling = new Set(reads.agent?.stillFilling ?? [])
  const cum: number[] = [0]
  const cumPeople: number[] = [0]
  let lastSpendDay: string | null = null
  for (let k = 0; k < daysGone; k++) {
    const day = shiftUtcDay(frame.from, k)
    if ((reads.daily.get(day) ?? 0) + (agentDaily.get(day) ?? 0) > 0) lastSpendDay = day
    cumPeople.push(cumPeople[k]! + (reads.daily.get(day) ?? 0))
    cum.push(cum[k]! + (reads.daily.get(day) ?? 0) + (agentDaily.get(day) ?? 0))
  }
  const used = cum[daysGone] ?? 0
  const spendUnknown = lowerBound && codexLowerBoundUsd(used) === 0

  let forecast: number | null = null
  const remaining = daysTotal - daysGone
  if (!incomplete && !lowerBound && !facts.ended && !closedMonth && settledDays >= 1 && remaining > 0) {
    const n = Math.min(PACE_DAYS, settledDays)
    // why(invariant): the people's pace and the agents' pace are worked out apart, the agents' from their own delivered days; elapsed days still filling are estimated at the agents' pace, so they count as neither zero nor missing.
    const agentRate = agentPace(reads.agent, agentDaily, frame.from, shiftUtcDay(frame.from, settledDays - 1))
    const rate = (cumPeople[settledDays]! - cumPeople[settledDays - n]!) / n + agentRate
    let fillingEstimate = 0
    for (const d of stillFilling) if (d >= frame.from && d <= frame.through) fillingEstimate += Math.max(0, agentRate - (agentDaily.get(d) ?? 0))
    forecast = used + fillingEstimate + rate * remaining
  }

  const ended = closedMonth ? false : facts.ended
  const timeGonePct = ended || daysGone >= daysTotal ? 100 : Math.round((daysGone / daysTotal) * 100)
  const usedPct = hasBudget && !incomplete && !spendUnknown ? (lowerBound ? codexLowerBoundPct(used, budget) : Math.round((used / budget) * 100)) : null
  const sinceLabel = closedMonth ? `in ${monthName(closedMonth)} ${closedMonth.slice(0, 4)}` : frame.kind === 'month' ? 'this month' : `since ${dayWords(frame.from)}`
  const endLabel = dayWords(frame.to)

  const chartPoints = cum
    .map((usd, x) => ({ x, usd: Number(usd.toFixed(2)), partial: x > 0 && ((todayInFrame && x === daysGone) || stillFilling.has(shiftUtcDay(frame.from, x - 1))) }))
    .filter((p) => keepsPoint(p.x, frame.from, daysGone, reads.denseFrom))
  const marks = tableMarks(frame, daysGone, daysTotal)
  const paceAt = (x: number) => (hasBudget && !incomplete ? (budget * x) / daysTotal : null)
  const table = marks.map((x) => ({
    label: dayWords(shiftUtcDay(frame.from, x - 1)),
    spent_usd: money(floored(cum[x] ?? 0)),
    pace_usd: paceAt(x) === null ? null : money(paceAt(x)!),
  }))

  // why(invariant): the replayed line is the amount a month in force, so it is drawn only on a frame of one calendar month; over several months the budget rises month by month to the months' amounts added up, or is one flat line when the history cannot rebuild that total.
  // why(invariant): a one-month frame keeps the step line, markers at their day, only when it moves and ends at the frame budget; under the month rule a top-up ending mid-month or a later edit counts for the whole month, so a line ending elsewhere would contradict the budget stated, and the flat line stays with no markers, the fail-closed of budgetRunningOf.
  const history = reads.budgetHistory ?? []
  const multiMonth = frame.months.length > 1
  const replayed = !multiMonth && history.length > 0 ? budgetStepsOf(history, frame) : null
  const budgetSteps = replayed && replayed.changes.length > 0 && Math.abs(replayedEndUsd(replayed) - (hasBudget ? budget : 0)) < 0.005 ? replayed : null
  const running = multiMonth && hasBudget && history.length > 0 ? budgetRunningOf(history, frame, budget) : null
  const budgetChanges = running ? running.changes : (budgetSteps?.changes ?? [])
  const budgetWords = usdWords(budget)
  const waiting = pending?.length ?? 0
  const sentence = incomplete
    ? incompleteSentenceOf(name, sinceLabel, used, waiting, ended)
    : spendUnknown
      ? [unknownSpendSentence(name, sinceLabel, budget), ...(waiting > 0 && !ended ? [requestsClause(waiting)] : [])].join(' ')
      : sentenceOf({ name, frame, ended, used, budget, usedPct, timeGonePct, forecast, waiting, sinceLabel, endLabel, atLeast: lowerBound })
  const chart: OutlookChart = {
    frame_kind: frame.kind,
    days_total: daysTotal,
    actual: chartPoints,
    pace_end_usd: hasBudget && !incomplete ? Number(budget.toFixed(2)) : null,
    forecast:
      forecast === null ? null : { from: { x: daysGone, usd: Number(used.toFixed(2)) }, to: { x: daysTotal, usd: Number(forecast.toFixed(2)) } },
    budget_usd: hasBudget ? Number(budget.toFixed(2)) : null,
    ...(budgetSteps ? { budget_start_usd: budgetSteps.startUsd } : {}),
    ...(running ? { budget_running: running.points } : {}),
    ...(budgetChanges.length > 0 ? { budget_changes: budgetChanges } : {}),
    labels: {
      start: frame.kind === 'month' ? dayWords(frame.from, false) : dayWords(frame.from),
      today: todayInFrame ? 'today' : dayWords(frame.through),
      end: frame.kind === 'month' ? `month end, ${dayWords(frame.to, false)}` : `end, ${endLabel}`,
    },
    aria_label: incomplete
      ? `${name}: AI spend ${sinceLabel} is ${atLeastWords(used)}, and the total is incomplete.`
      : `${name}: AI spend ${sinceLabel} is ${spendUnknown ? 'not known yet' : lowerBound ? atLeastWords(used) : usdWords(used)} with ${timeGonePct}% of the ${frame.kind === 'month' ? 'month' : 'time'} gone${
      hasBudget || budgetSteps ? `, against a ${budgetWords} budget${budgetChanges.length > 0 ? ` that changed ${budgetChanges.length === 1 ? 'once' : `${budgetChanges.length} times`}` : ''}` : ', with no budget set'
    }${forecast !== null ? `, forecast ${usdWords(forecast)} at the end` : ''}.`,
    table,
  }

  // why(invariant): kinds and tools are each cut to the people's total to the cent, so either list adds up to it; the tools are cut by the row the page shows and only then by their older names, as their models are, so a row and its models agree.
  const cut = <T extends { usd: number }>(rows: T[], keyOf: (r: T) => string, total?: number) =>
    toCents(rows, keyOf, total).map((r) => ({ ...r, usd: r.cents / 100, whole: r.usd, under: r.cents === 0 && r.usd > 0 }))
  const by_kind: OutlookKindRow[] = cut(reads.kinds.map((k) => ({ activity: k.activity, label: k.activity ?? OUTLOOK_NO_KIND_LABEL, usd: k.costUsd, unpriced: k.unpriced === true })), (k) => k.label)
    .map((k) => ({ activity: k.activity, label: k.label, cost_usd: money(k.unpriced ? codexLowerBoundUsd(k.whole) : k.usd), ...(k.unpriced ? { lower_bound: true as const } : k.under ? { under_cent: true as const } : {}) }))
    .sort((x, y) => Number(y.cost_usd) - Number(x.cost_usd))

  const sumBy = <T extends { usd: number }>(rows: readonly T[], keyOf: (r: T) => string): { key: string; usd: number }[] => {
    const sums = new Map<string, number>()
    for (const r of rows) sums.set(keyOf(r), (sums.get(keyOf(r)) ?? 0) + r.usd)
    return [...sums].map(([key, usd]) => ({ key, usd }))
  }
  const byKey = (r: { key: string }): string => r.key
  const toolRows = reads.tools.map((r) => ({ tool: r.tool, basis: basisOf(r.basis), usd: r.costUsd, unpriced: r.unpriced === true }))
  const unpricedTools = new Set(reads.tools.filter((r) => r.unpriced).map((r) => r.tool))
  const by_tool: OutlookToolRow[] = cut(sumBy(toolRows, (r) => aiToolClassOf(r.tool)), byKey)
    .flatMap((c) => cut(sumBy(toolRows.filter((r) => aiToolClassOf(r.tool) === c.key), (r) => r.tool), byKey, c.usd))
    .map(({ key: tool, usd }) => {
      const mine = toolRows.filter((r) => r.tool === tool)
      const floor = unpricedTools.has(tool)
      const bases = partCents(sumBy(mine, (r) => r.basis), byKey, usd, floor)
      const whole = mine.reduce((n, r) => n + r.usd, 0)
      return {
        tool,
        label: projectToolLabel(tool),
        total_usd: money(floor ? codexLowerBoundUsd(whole) : usd),
        ...(floor ? { lower_bound: true as const } : usd === 0 && whole > 0 ? { under_cent: true as const } : {}),
        bases: OUTLOOK_BASES.flatMap((basis) => {
          const at = bases.find((x) => x.key === basis)
          // why(invariant): a way in that brought only usage with no price is listed, and reads Unknown.
          const listed = at && (at.cents !== 0 || mine.some((r) => r.basis === basis && r.unpriced))
          return listed ? [{ basis, label: OUTLOOK_BASIS_LABEL[basis], cost_usd: centsUsd(at.cents) }] : []
        }),
      }
    })
    .sort((x, y) => Number(y.total_usd) - Number(x.total_usd))

  const requestTotal = (pending ?? []).reduce((a, r) => a + Number(r.amount_usd), 0)
  // why(invariant): a request is an amount a month and an approved one becomes a top-up from this UTC month to the end of the baseline in force now, so it adds that amount in each frame month from this one on that the baseline overlaps; with none, approving does not help this frame and nothing is claimed.
  const approvalMonths = reads.approvalMonths ?? frame.months.length
  const leaves = hasBudget && !incomplete && !lowerBound && approvalMonths > 0 ? budget + requestTotal * approvalMonths - used : null
  const requests =
    pending === null
      ? null
      : {
          items: pending,
          total_usd: money(requestTotal),
          leaves_usd: leaves === null ? null : money(leaves),
          leaves_line: leavesLine(frame.kind, pending.length, requestTotal, leaves),
        }

  const parts = reads.agent ? partsOf(reads.kinds, reads.agent, !!reads.agentIncomplete) : null
  return {
    project: { id: args.project.id, code: args.project.code, display_name: name, ended },
    frame: {
      kind: frame.kind,
      from: frame.from,
      to: frame.to,
      today,
      since_label: sinceLabel,
      days_total: daysTotal,
      days_gone: daysGone,
      last_spend_day: lastSpendDay,
      ...(closedMonth ? { closed_month: closedMonth } : {}),
      ...(args.rangeNote ? { range_note: rangeNoteOf(frame) } : {}),
    },
    sentence,
    used_usd: money(floored(used)),
    budget_usd: hasBudget ? money(budget) : null,
    used_pct: usedPct,
    time_gone_pct: timeGonePct,
    forecast_end_usd: forecast === null ? null : money(forecast),
    budget_request_prefill: prefillOf({ incomplete: incomplete || lowerBound, ended, budget, used, forecast, daysGone, daysTotal, kind: frame.kind, months: approvalMonths, frameMonths: frame.months.length }),
    chart,
    by_kind,
    by_tool,
    ...(reads.dollarsIncomplete ? { dollars_incomplete: reads.dollarsIncomplete } : {}),
    ...(reads.incompleteReasons && reads.incompleteReasons.length > 0 ? { incomplete_reasons: reads.incompleteReasons } : {}),
    ...(lowerBound ? { lower_bound: true as const } : {}),
    ...(parts ? { agents_linked: reads.agent!.linked, parts } : {}),
    ...(stillFilling.size > 0 ? { agent_still_filling: [...stillFilling].sort() } : {}),
    viewer: { can_decide: pending !== null },
    requests,
  }
}

export function budgetStepsOf(history: readonly PoolAllocationHistory[], frame: OutlookFrame): { startUsd: number; changes: OutlookBudgetChange[] } {
  const { startUsd, changes } = replayOf(history, frame)
  return { startUsd, changes }
}

const replayOf = (history: readonly PoolAllocationHistory[], frame: OutlookFrame) =>
  replayBudget(history, frame, { dayDiff, money, dayWords: (d) => dayWords(d, frame.kind !== 'month') })

function replayedEndUsd(r: { startUsd: number; changes: readonly OutlookBudgetChange[] }): number {
  return r.changes.length > 0 ? Number(r.changes[r.changes.length - 1]!.budget_after_usd) : r.startUsd
}

const monthStartMs = (month: string): number => Date.parse(`${month}-01T00:00:00Z`)
const nextMonthOf = (month: string): string => shiftUtcDay(utcMonthEnd(`${month}-01`), 1).slice(0, 7)

// why(invariant): a range touches a month as fetchProjectFrameBudget reads it: from inclusive and to exclusive as instants, open ends unbounded and an empty range in none, so a range ending at a month's first instant leaves that month out.
function overlapsMonth(s: BudgetState, month: string): boolean {
  const from = s.from === null ? -Infinity : Date.parse(s.from)
  const to = s.to === null ? Infinity : Date.parse(s.to)
  return from < to && from < monthStartMs(nextMonthOf(month)) && to > monthStartMs(month)
}

const startMs = (s: BudgetState): number => (s.from === null ? -Infinity : Date.parse(s.from))
const createdMs = (h: PoolAllocationHistory): number => {
  const at = h.createdAt ?? h.addedAt
  return at === null || at === undefined ? -Infinity : Date.parse(at)
}

// why(invariant): one month's budget, the rule fetchProjectFrameBudget applies in SQL, on each allocation's latest state: the baseline is the one baseline touching the month that starts latest (ties to the one created latest), never baselines added up, and every top-up touching the month adds on top.
export function monthBudgetUsd(history: readonly PoolAllocationHistory[], month: string): number {
  let baseline: { h: PoolAllocationHistory; s: BudgetState } | null = null
  let topUps = 0
  for (const h of history) {
    const s = h.current ?? (h.updates.length > 0 ? h.updates[h.updates.length - 1]!.state : h.initial)
    if (!overlapsMonth(s, month)) continue
    if (h.kind === 'top-up') topUps += s.amountUsd
    else if (baseline === null || startMs(s) > startMs(baseline.s) || (startMs(s) === startMs(baseline.s) && (createdMs(h) > createdMs(baseline.h) || (createdMs(h) === createdMs(baseline.h) && h.id > baseline.h.id)))) baseline = { h, s }
  }
  return (baseline?.s.amountUsd ?? 0) + topUps
}

// why(invariant): an edit or an added allocation takes effect in the first month, from the month it happened in, whose budget it changes by the month rule (shortening a top-up on 20 July to end on 15 July changes August first, as July still counts it in full); one that changes no month in the frame is not marked.
function firstChangedMonth(history: readonly PoolAllocationHistory[], t: number, months: readonly string[]): string | null {
  const before = historiesAt(history, t - 1)
  const after = historiesAt(history, t)
  return months.find((m) => Math.abs(monthBudgetUsd(before, m) - monthBudgetUsd(after, m)) >= 0.005) ?? null
}

// why(invariant): over several months the line is the running total of each month's amount, stepping up at each month's start on the scale of cumulative spend; when it does not end at the frame budget the history is incomplete, so nothing is drawn from it and the flat line stays.
// why(invariant): a change sits at the start of the month it takes effect in: the month of its instant, except a period that ends after a month's first instant (later on the 1st included), which that month still counts in full, so it takes effect the month after and not at all when that is past the frame.
// why(invariant): a marker states the budget a month of the month it sits in, by the same rule as the line, never the level replayed for one day, so it cannot contradict the line it sits on.
export function budgetRunningOf(history: readonly PoolAllocationHistory[], frame: OutlookFrame, budget: number): { points: { x: number; usd: number }[]; changes: OutlookBudgetChange[] } | null {
  const monthX = (month: string) => Math.max(0, dayDiff(frame.from, `${month}-01`))
  let total = 0
  const monthly = frame.months.map((month) => monthBudgetUsd(history, month))
  const points = frame.months.map((month, i) => {
    total += monthly[i]!
    return { x: monthX(month), usd: Number(total.toFixed(2)) }
  })
  if (Math.abs(total - budget) >= 0.005) return null
  const lastMonth = frame.months[frame.months.length - 1]!
  // why(invariant): the replay starts at the first touched month's start, not the frame's first day, so a period that ended in that month before a mid-month frame start is still marked where the line drops for it; other changes before the frame's first day are already in the line's starting level and stay unmarked, as before.
  const replay = replayOf(history, { ...frame, from: `${frame.months[0]!}-01` })
  const frameStartMs = Date.parse(`${frame.from}T00:00:00Z`)
  const placed = replay.changes.flatMap((c, i) => {
    const at = replay.instants[i]!
    if (Date.parse(at) <= frameStartMs && c.kind !== 'ended') return []
    const own = at.slice(0, 7)
    const month = c.kind === 'ended' || c.kind === 'started' ? (c.kind === 'ended' && Date.parse(at) !== monthStartMs(own) ? nextMonthOf(own) : own) : firstChangedMonth(history, Date.parse(at), frame.months.filter((m) => m >= own))
    return month === null || month > lastMonth ? [] : [{ ...c, x: monthX(month), month }]
  })
  // why(invariant): the line opens at the first month's budget with no step, so a change inside the first month is marked on its own; every later month is one marker for the step the line takes into it, credited to the changes that take effect there, so a superseded end, an edit undone in the same month or two changes in one month can never state more or less than the line moves.
  const changes: OutlookBudgetChange[] = []
  for (const [i, month] of frame.months.entries()) {
    const here = placed.filter((c) => c.month === month)
    if (i === 0) {
      changes.push(...here.map((c) => ({ ...c, budget_after_usd: money(monthly[0]!) })))
      continue
    }
    const step = monthly[i]! - monthly[i - 1]!
    const last = here[here.length - 1]
    if (!last || Math.abs(step) < 0.005) continue
    const kinds = new Set(here.map((c) => c.kind))
    const signFits = last.kind === 'ended' ? step < 0 : last.kind === 'edit' || step > 0
    const names = (pick: (c: OutlookBudgetChange) => string | null) => [...new Set(here.map(pick).filter((n): n is string => n !== null))].join(', ') || null
    const viaRequest = here.some((c) => c.via === 'request')
    changes.push({
      ...last,
      kind: kinds.size === 1 && signFits ? last.kind : 'edit',
      amount_usd: money(step),
      budget_after_usd: money(monthly[i]!),
      via: viaRequest ? 'request' : 'direct',
      asked_by: viaRequest ? names((c) => c.asked_by) : null,
      approved_by: names((c) => c.approved_by),
    })
  }
  changes.sort((a, b) => a.day.localeCompare(b.day))
  return { points, changes }
}

// why(invariant): the note names the frame the figures are for, so a reader who chose a longer range sees which month, or which dates, the outlook answers.
export function rangeNoteOf(frame: OutlookFrame): string {
  const tail = 'not for the range chosen above.'
  if (frame.kind === 'month') return `This answers for ${monthName(frame.from.slice(0, 7))} ${frame.from.slice(0, 4)}, ${tail}`
  return `This answers for the project's life, ${dayWords(frame.from, false)} to ${dayWords(frame.to)}, ${tail}`
}

const PREFILL_STEP_USD = 50
const PREFILL_MAX_USD = 9_999_999

// why(invariant): the figures are the ones the sentence states (same rounding through usdWords); none while the total is incomplete or no overshoot is forecast, so the form opens empty as before.
// why(invariant): a request is an amount a month added in each frame month from this one on that the baseline in force now overlaps, so the overshoot is spread over those months before rounding up; with none, a request does not reach this frame and no amount is suggested.
function prefillOf(a: { incomplete: boolean; ended: boolean; budget: number; used: number; forecast: number | null; daysGone: number; daysTotal: number; kind: 'project' | 'month'; months: number; frameMonths: number }): BudgetRequestPrefill | null {
  if (a.incomplete || a.ended || a.forecast === null || !(a.budget > 0) || !(a.months > 0)) return null
  const overCents = Math.round(Number(a.forecast.toFixed(2)) * 100) - Math.round(Number(a.budget.toFixed(2)) * 100)
  if (!(overCents > 0)) return null
  const stepCents = PREFILL_STEP_USD * 100
  const months = a.months
  const amount = (Math.ceil(overCents / months / stepCents) * stepCents) / 100
  if (amount > PREFILL_MAX_USD) return null
  const end = a.kind === 'month' ? 'the month' : 'the project'
  const spread =
    months !== a.frameMonths
      ? ` Approved now, a request adds to ${months} of its ${a.frameMonths} months (from this month to the end of the budget in force), so that is ${usdWords(amount)} a month.`
      : months > 1
        ? ` Over its ${months} months that is ${usdWords(amount)} a month.`
        : ''
  return {
    amount_usd: String(amount),
    reason: `Spent ${usdWords(a.used)} of the ${usdWords(a.budget)} budget by day ${a.daysGone} of ${a.daysTotal}. At this pace ${end} ends at ${usdWords(a.forecast)}, ${usdWords(a.forecast - a.budget)} over.${spread}`,
  }
}

function leavesLine(kind: 'project' | 'month', count: number, total: number, leaves: number | null): string | null {
  if (count === 0 || leaves === null) return null
  const until = kind === 'month' ? 'this month' : 'to the end'
  const asked = count === 1 ? 'the request' : 'all requests'
  return leaves >= 0
    ? `Approving ${asked} as asked adds ${usdWords(total)} a month and leaves ${usdWords(leaves)} to spend ${until}.`
    : `Approving ${asked} as asked adds ${usdWords(total)} a month, and the project is still ${usdWords(-leaves)} over budget.`
}

// why(perf): history before denseFrom is read per month, so the chart keeps only month ends there and every day after it.
function keepsPoint(x: number, from: string, daysGone: number, denseFrom: string | undefined): boolean {
  if (denseFrom === undefined || x === 0 || x === daysGone) return true
  const day = shiftUtcDay(from, x - 1)
  return day >= denseFrom || day === utcMonthEnd(day)
}

function tableMarks(frame: OutlookFrame, daysGone: number, daysTotal: number): number[] {
  if (daysGone <= 0) return []
  const marks = new Set<number>([daysGone])
  if (frame.kind === 'month') {
    for (let x = 7; x < daysGone; x += 7) marks.add(x)
  } else {
    for (const m of frame.months) {
      const x = dayDiff(frame.from, earlier(utcMonthEnd(`${m}-01`), frame.through)) + 1
      if (x >= 1 && x <= daysGone) marks.add(x)
    }
  }
  marks.add(Math.min(daysGone, daysTotal))
  return [...marks].sort((a, b) => a - b).slice(-MAX_TABLE_ROWS)
}

// why(invariant): the parts are the same dollars as the total, grouped, so they add up to it: each kind of work lands in exactly one part, a kind not in the list lands in "kind of work not given", and the agents' run cost is its own part.
export function partsOf(kinds: OutlookReads['kinds'], agent: NonNullable<OutlookReads['agent']>, agentIncomplete = false): CostPartRow[] {
  const floors = new Set<string>(agentIncomplete ? ['run'] : [])
  const sums = { build: 0, support: 0, run: agent.runUsd, 'not-given': 0 }
  for (const k of kinds) {
    const p = partOfKind(k.activity, agent.mapping)
    sums[p === 'not-given' ? 'not-given' : p] += k.costUsd
    if (k.unpriced) floors.add(p)
  }
  return (['build', 'support', 'run', 'not-given'] as const).map((part) => ({ part, label: COST_PART_LABEL[part], cost_usd: money(floors.has(part) ? codexLowerBoundUsd(sums[part]) : sums[part]), ...(floors.has(part) ? { lower_bound: true as const } : sums[part] > 0 && money(sums[part]) === '0.00' ? { under_cent: true as const } : {}) }))
}

function agentPace(
  agent: OutlookReads['agent'],
  daily: ReadonlyMap<string, number>,
  frameFrom: string,
  settledDay: string,
): number {
  if (!agent?.deliveredThrough) return 0
  const end = agent.deliveredThrough < settledDay ? agent.deliveredThrough : settledDay
  const start = agent.firstTaggedDay && agent.firstTaggedDay > frameFrom ? agent.firstTaggedDay : frameFrom
  const n = Math.min(PACE_DAYS, dayDiff(start, end) + 1)
  if (n < 1) return 0
  let sum = 0
  for (let k = 0; k < n; k++) sum += daily.get(shiftUtcDay(end, -k)) ?? 0
  return sum / n
}
