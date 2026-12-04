import type { UnitForecastDay } from '#shared/ai-budget/unit-forecast'
import { niceCeil, type ChartLayout } from './chart-geometry'

// why(invariant): the x axis is the day of this month and nothing else; the server decided which day is still filling, so the chart never reads the clock.
export interface UnitChart {
  yMax: number
  ticks: { value: number; y: number }[]
  actualPath: string
  forecastPath: string
  lastMonthPath: string
  budgetY: number | null
  partialRect: { x: number; width: number } | null
  dayTicks: { x: number; label: string }[]
  endX: number
}

const fmt = (n: number) => n.toFixed(1)
const pathOf = (pts: { x: number; y: number }[]) => pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${fmt(p.x)},${fmt(p.y)}`).join(' ')

export function buildUnitChart(a: {
  days: UnitForecastDay[]
  lastMonth: { dayOfMonth: number; cumulativeUsd: number }[]
  budgetUsd: number | null
  layout: ChartLayout
}): UnitChart {
  const { days, lastMonth, budgetUsd, layout } = a
  const n = Math.max(days.length, 1)
  const plotW = layout.width - layout.left - layout.right
  const plotH = layout.height - layout.top - layout.bottom
  const xOf = (i: number) => layout.left + (n === 1 ? 0 : (i / (n - 1)) * plotW)
  const values = [
    budgetUsd ?? 0,
    ...days.map((d) => Math.max(d.cumulativeActualUsd ?? 0, d.cumulativeForecastUsd ?? 0)),
    ...lastMonth.filter((p) => p.dayOfMonth <= n).map((p) => p.cumulativeUsd),
  ]
  const yMax = niceCeil(Math.max(...values, 0))
  const yOf = (v: number) => layout.top + plotH - (v / yMax) * plotH
  const ticks = [0, 1, 2, 3, 4].map((i) => ({ value: (yMax / 4) * i, y: yOf((yMax / 4) * i) }))

  const actual: { x: number; y: number }[] = []
  const forecast: { x: number; y: number }[] = []
  let lastActual = -1
  days.forEach((d, i) => {
    if (d.cumulativeActualUsd !== null) {
      actual.push({ x: xOf(i), y: yOf(d.cumulativeActualUsd) })
      lastActual = i
    }
  })
  days.forEach((d, i) => {
    if (d.cumulativeForecastUsd !== null && i >= lastActual) forecast.push({ x: xOf(i), y: yOf(d.cumulativeForecastUsd) })
  })
  const partialIdx = days.findIndex((d) => d.partial)
  // why(invariant): every elapsed day after settledThrough is partial, so the hatch spans the whole run, not its first day.
  let partialEnd = partialIdx
  while (partialEnd >= 0 && partialEnd + 1 < n && days[partialEnd + 1]!.partial) partialEnd += 1
  const step = n === 1 ? plotW : plotW / (n - 1)
  const lastMonthPts = lastMonth.filter((p) => p.dayOfMonth >= 1 && p.dayOfMonth <= n).map((p) => ({ x: xOf(p.dayOfMonth - 1), y: yOf(p.cumulativeUsd) }))
  const dayTicks = days.flatMap((d, i) => (i === 0 || (i + 1) % 5 === 0 ? [{ x: xOf(i), label: String(i + 1) }] : []))
  return {
    yMax,
    ticks,
    actualPath: pathOf(actual),
    forecastPath: forecast.length > 1 ? pathOf(forecast) : '',
    lastMonthPath: lastMonthPts.length > 1 ? pathOf(lastMonthPts) : '',
    budgetY: budgetUsd !== null && budgetUsd > 0 ? yOf(budgetUsd) : null,
    partialRect: partialIdx >= 0 ? hatch(xOf(partialIdx) - step / 2, xOf(partialEnd) + step / 2, layout.left, layout.width - layout.right) : null,
    dayTicks,
    endX: layout.width - layout.right,
  }
}

// why(invariant): the hatch stays inside the plot when the partial run touches its first or last day.
function hatch(from: number, to: number, left: number, right: number): { x: number; width: number } {
  const x = Math.max(from, left)
  return { x, width: Math.max(0, Math.min(to, right) - x) }
}
