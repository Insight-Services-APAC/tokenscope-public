import { shiftUtcDay, utcMonthEnd } from '../../shared/reports/clock'
import { replayBudget, type PoolAllocationHistory } from './budget-replay'
import { resolveReportWindow } from '../reporting/params'
import { formatMonthWords } from '../../shared/format/month-words'
import { githubSurfaceAdapter } from '../../shared/usage/github-surface'
import { M365_COPILOT_TOOL, MICROSOFT_LANE_LABEL } from '../../shared/usage/microsoft-surface'
import { toolLabel } from '../../shared/usage/surface'
import { AI_TOOL_LABEL } from '../../shared/usage/me-ai-budget'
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
  kinds: readonly { activity: string | null; costUsd: number }[]
  tools: readonly { tool: string; basis: string; costUsd: number }[]
  dollarsIncomplete: string | null
  agentIncomplete?: boolean
  incompleteReasons?: string[]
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

function requestsClause(count: number): string {
  return count === 1 ? '1 request waits for you.' : `${count} requests wait for you.`
}

function incompleteSentenceOf(name: string, sinceLabel: string, used: number, waiting: number, ended: boolean): string {
  const parts = [`${name} has spent at least ${usdWords(used)} ${sinceLabel}. The total is incomplete, so no budget status or forecast is shown.`]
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
}): string {
  const { name, frame, used, budget } = a
  const parts: string[] = []
  if (frame.closedMonth) {
    const month = monthName(frame.closedMonth)
    parts.push(
      budget > 0
        ? `${name} used ${a.usedPct}% of ${month}'s AI budget (${usdWords(used)} of ${usdWords(budget)}).`
        : `${name} spent ${usdWords(used)} ${a.sinceLabel}. No AI budget was set for it.`,
    )
  } else if (!(budget > 0)) {
    parts.push(
      frame.kind === 'month'
        ? `${name} has spent ${usdWords(used)} this month. No AI budget is set for it.`
        : `${name} has spent ${usdWords(used)} ${a.sinceLabel}. No AI budget is set for it.`,
    )
  } else if (a.ended) {
    parts.push(`${name} ended on ${a.endLabel} having used ${a.usedPct}% of its AI budget (${usdWords(used)} of ${usdWords(budget)}).`)
  } else if (frame.kind === 'month') {
    parts.push(`${name} has used ${a.usedPct}% of this month's AI budget with ${a.timeGonePct}% of the month gone.`)
    if (a.forecast !== null) {
      parts.push(
        a.forecast > budget
          ? `At this pace the month ends at ${usdWords(a.forecast)}, ${usdWords(a.forecast - budget)} over the ${usdWords(budget)} budget.`
          : `At this pace the month ends at ${usdWords(a.forecast)} of ${usdWords(budget)}.`,
      )
    }
  } else {
    parts.push(`${name} has used ${a.usedPct}% of its AI budget with ${a.timeGonePct}% of its time gone.`)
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

  let forecast: number | null = null
  const remaining = daysTotal - daysGone
  if (!incomplete && !facts.ended && !closedMonth && settledDays >= 1 && remaining > 0) {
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
  const usedPct = hasBudget && !incomplete ? Math.round((used / budget) * 100) : null
  const sinceLabel = closedMonth ? `in ${monthName(closedMonth)} ${closedMonth.slice(0, 4)}` : frame.kind === 'month' ? 'this month' : `since ${dayWords(frame.from)}`
  const endLabel = dayWords(frame.to)

  const chartPoints = cum
    .map((usd, x) => ({ x, usd: Number(usd.toFixed(2)), partial: x > 0 && ((todayInFrame && x === daysGone) || stillFilling.has(shiftUtcDay(frame.from, x - 1))) }))
    .filter((p) => keepsPoint(p.x, frame.from, daysGone, reads.denseFrom))
  const marks = tableMarks(frame, daysGone, daysTotal)
  const paceAt = (x: number) => (hasBudget && !incomplete ? (budget * x) / daysTotal : null)
  const table = marks.map((x) => ({
    label: dayWords(shiftUtcDay(frame.from, x - 1)),
    spent_usd: money(cum[x] ?? 0),
    pace_usd: paceAt(x) === null ? null : money(paceAt(x)!),
  }))

  // why(invariant): the replayed line is shown when it moves or when it differs from the budget the frame reads now (a month before a later raise), so the response is unchanged for an untouched budget.
  const replayed = (reads.budgetHistory?.length ?? 0) > 0 ? budgetStepsOf(reads.budgetHistory!, frame) : null
  const budgetSteps = replayed && (replayed.changes.length > 0 || Math.abs(replayed.startUsd - (hasBudget ? budget : 0)) >= 0.005) ? replayed : null
  const budgetWords = budgetSteps && budgetSteps.changes.length === 0 ? usdWords(budgetSteps.startUsd) : usdWords(budget)
  const waiting = pending?.length ?? 0
  const sentence = incomplete
    ? incompleteSentenceOf(name, sinceLabel, used, waiting, ended)
    : sentenceOf({ name, frame, ended, used, budget, usedPct, timeGonePct, forecast, waiting, sinceLabel, endLabel })
  const chart: OutlookChart = {
    frame_kind: frame.kind,
    days_total: daysTotal,
    actual: chartPoints,
    pace_end_usd: hasBudget && !incomplete ? Number(budget.toFixed(2)) : null,
    forecast:
      forecast === null ? null : { from: { x: daysGone, usd: Number(used.toFixed(2)) }, to: { x: daysTotal, usd: Number(forecast.toFixed(2)) } },
    budget_usd: hasBudget ? Number(budget.toFixed(2)) : null,
    ...(budgetSteps ? { budget_start_usd: budgetSteps.startUsd } : {}),
    ...(budgetSteps && budgetSteps.changes.length > 0 ? { budget_changes: budgetSteps.changes } : {}),
    labels: {
      start: frame.kind === 'month' ? dayWords(frame.from, false) : dayWords(frame.from),
      today: todayInFrame ? 'today' : dayWords(frame.through),
      end: frame.kind === 'month' ? `month end, ${dayWords(frame.to, false)}` : `end, ${endLabel}`,
    },
    aria_label: incomplete
      ? `${name}: AI spend ${sinceLabel} is at least ${usdWords(used)}, and the total is incomplete.`
      : `${name}: AI spend ${sinceLabel} is ${usdWords(used)} with ${timeGonePct}% of the ${frame.kind === 'month' ? 'month' : 'time'} gone${
      hasBudget || budgetSteps ? `, against a ${budgetWords} budget${budgetSteps && budgetSteps.changes.length > 0 ? ` that changed ${budgetSteps.changes.length === 1 ? 'once' : `${budgetSteps.changes.length} times`}` : ''}` : ', with no budget set'
    }${forecast !== null ? `, forecast ${usdWords(forecast)} at the end` : ''}.`,
    table,
  }

  const by_kind: OutlookKindRow[] = reads.kinds
    .map((k) => ({ activity: k.activity, label: k.activity ?? OUTLOOK_NO_KIND_LABEL, cost_usd: money(k.costUsd) }))
    .sort((a, b) => Number(b.cost_usd) - Number(a.cost_usd))

  const toolMap = new Map<string, Map<OutlookBasis, number>>()
  for (const r of reads.tools) {
    const bases = toolMap.get(r.tool) ?? new Map<OutlookBasis, number>()
    const b = basisOf(r.basis)
    bases.set(b, (bases.get(b) ?? 0) + r.costUsd)
    toolMap.set(r.tool, bases)
  }
  const by_tool: OutlookToolRow[] = [...toolMap.entries()]
    .map(([tool, bases]) => ({
      tool,
      label: projectToolLabel(tool),
      total: [...bases.values()].reduce((a, v) => a + v, 0),
      bases: OUTLOOK_BASES.filter((b) => (bases.get(b) ?? 0) !== 0).map((b) => ({
        basis: b,
        label: OUTLOOK_BASIS_LABEL[b],
        cost_usd: money(bases.get(b)!),
      })),
    }))
    .sort((a, b) => b.total - a.total)
    .map(({ total, ...row }) => ({ ...row, total_usd: money(total) }))

  const requestTotal = (pending ?? []).reduce((a, r) => a + Number(r.amount_usd), 0)
  const leaves = hasBudget && !incomplete ? budget + requestTotal - used : null
  const requests =
    pending === null
      ? null
      : {
          items: pending,
          total_usd: money(requestTotal),
          leaves_usd: leaves === null ? null : money(leaves),
          leaves_line: leavesLine(frame.kind, pending.length, requestTotal, leaves),
        }

  const parts = reads.agent ? partsOf(reads.kinds, reads.agent) : null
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
    used_usd: money(used),
    budget_usd: hasBudget ? money(budget) : null,
    used_pct: usedPct,
    time_gone_pct: timeGonePct,
    forecast_end_usd: forecast === null ? null : money(forecast),
    budget_request_prefill: prefillOf({ incomplete, ended, budget, used, forecast, daysGone, daysTotal, kind: frame.kind }),
    chart,
    by_kind,
    by_tool,
    ...(reads.dollarsIncomplete ? { dollars_incomplete: reads.dollarsIncomplete } : {}),
    ...(reads.incompleteReasons && reads.incompleteReasons.length > 0 ? { incomplete_reasons: reads.incompleteReasons } : {}),
    ...(parts ? { agents_linked: reads.agent!.linked, parts } : {}),
    ...(stillFilling.size > 0 ? { agent_still_filling: [...stillFilling].sort() } : {}),
    viewer: { can_decide: pending !== null },
    requests,
  }
}

export function budgetStepsOf(history: readonly PoolAllocationHistory[], frame: OutlookFrame): { startUsd: number; changes: OutlookBudgetChange[] } {
  return replayBudget(history, frame, { dayDiff, money, dayWords: (d) => dayWords(d, frame.kind !== 'month') })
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
function prefillOf(a: { incomplete: boolean; ended: boolean; budget: number; used: number; forecast: number | null; daysGone: number; daysTotal: number; kind: 'project' | 'month' }): BudgetRequestPrefill | null {
  if (a.incomplete || a.ended || a.forecast === null || !(a.budget > 0)) return null
  const overCents = Math.round(Number(a.forecast.toFixed(2)) * 100) - Math.round(Number(a.budget.toFixed(2)) * 100)
  if (!(overCents > 0)) return null
  const stepCents = PREFILL_STEP_USD * 100
  const amount = (Math.ceil(overCents / stepCents) * stepCents) / 100
  if (amount > PREFILL_MAX_USD) return null
  const end = a.kind === 'month' ? 'the month' : 'the project'
  return {
    amount_usd: String(amount),
    reason: `Spent ${usdWords(a.used)} of the ${usdWords(a.budget)} budget by day ${a.daysGone} of ${a.daysTotal}. At this pace ${end} ends at ${usdWords(a.forecast)}, ${usdWords(a.forecast - a.budget)} over.`,
  }
}

function leavesLine(kind: 'project' | 'month', count: number, total: number, leaves: number | null): string | null {
  if (count === 0 || leaves === null) return null
  const until = kind === 'month' ? 'this month' : 'to the end'
  const asked = count === 1 ? 'the request' : 'all requests'
  return leaves >= 0
    ? `Approving ${asked} as asked adds ${usdWords(total)} and leaves ${usdWords(leaves)} to spend ${until}.`
    : `Approving ${asked} as asked adds ${usdWords(total)}, and the project is still ${usdWords(-leaves)} over budget.`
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
export function partsOf(kinds: OutlookReads['kinds'], agent: NonNullable<OutlookReads['agent']>): CostPartRow[] {
  const sums = { build: 0, support: 0, run: agent.runUsd, 'not-given': 0 }
  for (const k of kinds) {
    const p = partOfKind(k.activity, agent.mapping)
    sums[p === 'not-given' ? 'not-given' : p] += k.costUsd
  }
  return (['build', 'support', 'run', 'not-given'] as const).map((part) => ({ part, label: COST_PART_LABEL[part], cost_usd: money(sums[part]) }))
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
