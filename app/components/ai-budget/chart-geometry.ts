import type { BudgetToolKey } from '#shared/schemas/ai-budget'
import type { ChartDay, ForecastLine } from '#shared/ai-budget/types'

// why(invariant): the stack is the spend the total counts: OpenAI once its bill is read, and never indicative Codex usage, which is not in that total (its card and table column show it).
export const TOOL_ORDER: BudgetToolKey[] = ['anthropic', 'github', 'openai', 'microsoft']
export const stackOrder = (openaiBilled: boolean): BudgetToolKey[] => TOOL_ORDER.filter((t) => t !== 'openai' || openaiBilled)

const CUM = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334]

export function isLeapYear(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
}

export function daysInYear(y: number): number {
  return isLeapYear(y) ? 366 : 365
}

export function dayOfYear(day: string): number {
  const y = Number(day.slice(0, 4))
  const m = Number(day.slice(5, 7))
  const d = Number(day.slice(8, 10))
  return CUM[m - 1]! + d + (m > 2 && isLeapYear(y) ? 1 : 0)
}

export interface Pt {
  x: number
  y: number
}

export interface ChartLayout {
  width: number
  height: number
  left: number
  right: number
  top: number
  bottom: number
}

export interface StackedChart {
  yMax: number
  ticks: { value: number; y: number }[]
  settledAreas: Record<BudgetToolKey, string>
  partialAreas: Record<BudgetToolKey, string>
  forecastLines: Record<BudgetToolKey, string>
  budgetLine: string
  budgetFuture: string
  todayX: number | null
  lastSettledX: number | null
  monthTicks: { x: number; label: string }[]
  hasPartial: boolean
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export function niceCeil(v: number): number {
  if (v <= 0) return 1
  const pow = 10 ** Math.floor(Math.log10(v))
  const n = v / pow
  const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10
  return step * pow
}

export function compactUsd(v: number): string {
  if (v >= 1_000_000) return `$${+(v / 1_000_000).toFixed(1)}M`
  if (v >= 1000) return `$${+(v / 1000).toFixed(v % 1000 === 0 ? 0 : 1)}k`
  return `$${v}`
}

function pathOf(points: Pt[]): string {
  return points.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
}

function areaOf(top: Pt[], bottom: Pt[]): string {
  if (top.length === 0) return ''
  return `${pathOf(top)} ${[...bottom].reverse().map((p) => `L${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')} Z`
}

export function buildStacked(args: {
  year: number
  days: ChartDay[]
  forecast: ForecastLine[]
  budgetYearUsd: number | null
  openaiBilled?: boolean
  today: string
  layout: ChartLayout
}): StackedChart {
  const { year, days, forecast, budgetYearUsd, today, layout } = args
  const order = stackOrder(args.openaiBilled === true)
  const len = daysInYear(year)
  const plotW = layout.width - layout.left - layout.right
  const plotH = layout.height - layout.top - layout.bottom
  const xOf = (day: string) => layout.left + ((dayOfYear(day) - 1) / len) * plotW
  const endX = layout.left + plotW

  const val = (d: ChartDay, t: BudgetToolKey): number => d[t] ?? 0
  const lastDay = days[days.length - 1]
  const fcPoints = new Map<BudgetToolKey, Map<string, number>>()
  for (const f of forecast) fcPoints.set(f.tool, new Map(f.points.map((p) => [p.day, p.cumulative_usd])))
  const fcDays = [...new Set(forecast.flatMap((f) => f.points.map((p) => p.day)))].sort()

  const tops = (t: BudgetToolKey): { day: string; lo: number; hi: number }[] => {
    const out: { day: string; lo: number; hi: number }[] = []
    const carry: Record<BudgetToolKey, number> = {
      anthropic: lastDay?.anthropic ?? 0,
      github: lastDay?.github ?? 0,
      microsoft: lastDay?.microsoft ?? 0,
      openai: lastDay?.openai ?? 0,
    }
    for (const d of fcDays) {
      for (const k of order) {
        const v = fcPoints.get(k)?.get(d)
        if (v !== undefined) carry[k] = v
      }
      let lo = 0
      for (const k of order) {
        if (k === t) break
        lo += carry[k]
      }
      out.push({ day: d, lo, hi: lo + carry[t] })
    }
    return out
  }

  const budgetMax = Math.max(0, budgetYearUsd ?? 0, ...days.map((d) => d.budget_line_usd ?? 0))
  const stackMax = Math.max(0, ...days.map((d) => order.reduce((s, t) => s + val(d, t), 0)))
  const fcMax = Math.max(0, ...order.map((t) => Math.max(0, ...tops(t).map((p) => p.hi))))
  const yMax = niceCeil(Math.max(budgetMax, stackMax, fcMax))
  const yOf = (v: number) => layout.top + plotH - (v / yMax) * plotH
  const ticks = [0, 1, 2, 3, 4].map((i) => ({ value: (yMax / 4) * i, y: yOf((yMax / 4) * i) }))

  const settled = days.filter((d) => d.settled)
  const partial = days.filter((d) => !d.settled)
  const partialFrom = settled.length > 0 ? [settled[settled.length - 1]!, ...partial] : partial
  const bounds = (list: ChartDay[], t: BudgetToolKey) => {
    const idx = order.indexOf(t)
    const lo = (d: ChartDay) => order.slice(0, idx).reduce((s, k) => s + val(d, k), 0)
    return {
      top: list.map((d) => ({ x: xOf(d.day), y: yOf(lo(d) + val(d, t)) })),
      bottom: list.map((d) => ({ x: xOf(d.day), y: yOf(lo(d)) })),
    }
  }
  const settledAreas = {} as Record<BudgetToolKey, string>
  const partialAreas = {} as Record<BudgetToolKey, string>
  const forecastLines = {} as Record<BudgetToolKey, string>
  for (const t of order) {
    const s = bounds(settled, t)
    settledAreas[t] = areaOf(s.top, s.bottom)
    const p = bounds(partial.length > 0 ? partialFrom : [], t)
    partialAreas[t] = areaOf(p.top, p.bottom)
    const fcTops = tops(t)
    const from = lastDay ? [{ x: xOf(lastDay.day), y: yOf(order.slice(0, order.indexOf(t) + 1).reduce((a, k) => a + val(lastDay, k), 0)) }] : []
    forecastLines[t] = fcTops.length > 0 && fcPoints.has(t) ? pathOf([...from, ...fcTops.map((p2) => ({ x: xOf(p2.day), y: yOf(p2.hi) }))]) : ''
  }

  const budgetPts = days.filter((d) => d.budget_line_usd !== null).map((d) => ({ x: xOf(d.day), y: yOf(d.budget_line_usd as number) }))
  const lastBudget = budgetPts[budgetPts.length - 1]
  const budgetFuture = lastBudget && budgetYearUsd !== null ? pathOf([lastBudget, { x: endX, y: yOf(budgetYearUsd) }]) : ''

  const monthTicks = MONTHS.map((label, i) => ({ x: xOf(`${year}-${String(i + 1).padStart(2, '0')}-01`), label }))
  const lastSettled = settled[settled.length - 1]
  return {
    yMax,
    ticks,
    settledAreas,
    partialAreas,
    forecastLines,
    budgetLine: pathOf(budgetPts),
    budgetFuture,
    todayX: today.startsWith(String(year)) ? xOf(today) : null,
    lastSettledX: lastSettled ? xOf(lastSettled.day) : null,
    monthTicks,
    hasPartial: partial.length > 0,
  }
}
