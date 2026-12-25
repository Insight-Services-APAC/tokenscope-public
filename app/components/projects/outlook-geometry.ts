import type { OutlookBudgetChange, OutlookChart } from '#shared/schemas/project-outlook'
import { niceCeil } from '../ai-budget/chart-geometry'

export interface OutlookLayout {
  width: number
  height: number
  left: number
  right: number
  top: number
  bottom: number
  yMax?: number
}

export interface OutlookGeometry {
  yMax: number
  ticks: { value: number; y: number }[]
  settledPath: string
  partialPath: string
  forecastPath: string
  pacePath: string
  budgetY: number | null
  budgetPath: string
  budgetEnd: { usd: number; y: number } | null
  budgetMarks: { x: number; y: number; change: OutlookBudgetChange }[]
  todayX: number
  endX: number
  startX: number
  todayDot: { x: number; y: number }
}

const pathOf = (pts: { x: number; y: number }[]): string =>
  pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')

export function buildOutlookGeometry(chart: OutlookChart, layout: OutlookLayout): OutlookGeometry {
  const plotW = layout.width - layout.left - layout.right
  const plotH = layout.height - layout.top - layout.bottom
  const last = chart.actual[chart.actual.length - 1] ?? { x: 0, usd: 0, partial: false }
  const running = chart.budget_running && chart.budget_running.length > 0 ? chart.budget_running : null
  // why(invariant): on the running line a change's amount a month is not a level of the line, so the axis is sized by the running total instead
  const budgetLevels = running ? running.map((p) => p.usd) : [chart.budget_start_usd ?? 0, ...(chart.budget_changes ?? []).map((c) => Number(c.budget_after_usd))]
  const yMax = layout.yMax ?? niceCeil(Math.max(chart.budget_usd ?? 0, ...budgetLevels, chart.forecast?.to.usd ?? 0, last.usd, chart.pace_end_usd ?? 0))
  const xOf = (x: number) => layout.left + (chart.days_total > 0 ? (x / chart.days_total) * plotW : 0)
  const yOf = (v: number) => layout.top + plotH - (v / yMax) * plotH
  const settled = chart.actual.filter((p) => !p.partial)
  const partial = chart.actual.filter((p) => p.partial)
  const settledEnd = settled[settled.length - 1]
  const toPt = (p: { x: number; usd: number }) => ({ x: xOf(p.x), y: yOf(p.usd) })
  const steps = chart.budget_changes ?? []
  const budgetPoints: { x: number; y: number }[] = []
  let endLevel = chart.budget_start_usd ?? 0
  // why(invariant): a frame of several months draws the running total of the monthly amounts as steps at each month's start, and each change sits on it at the level after the step at its x
  const runningAt = (x: number) => (running ?? []).reduce((v, p) => (p.x <= x ? p.usd : v), 0)
  if (running) {
    running.forEach((p, i) => {
      if (i > 0) budgetPoints.push(toPt({ x: p.x, usd: endLevel }))
      endLevel = p.usd
      budgetPoints.push(toPt({ x: p.x, usd: endLevel }))
    })
    budgetPoints.push(toPt({ x: chart.days_total, usd: endLevel }))
  } else if (chart.budget_start_usd !== undefined) {
    budgetPoints.push(toPt({ x: 0, usd: endLevel }))
    for (const c of steps) {
      budgetPoints.push(toPt({ x: c.x, usd: endLevel }))
      endLevel = Number(c.budget_after_usd)
      budgetPoints.push(toPt({ x: c.x, usd: endLevel }))
    }
    budgetPoints.push(toPt({ x: chart.days_total, usd: endLevel }))
  }
  return {
    yMax,
    ticks: [0, 1, 2, 3, 4].map((i) => ({ value: (yMax / 4) * i, y: yOf((yMax / 4) * i) })),
    settledPath: settled.length > 1 ? pathOf(settled.map(toPt)) : '',
    partialPath: settledEnd && partial.length > 0 ? pathOf([settledEnd, ...partial].map(toPt)) : '',
    forecastPath: chart.forecast ? pathOf([toPt(chart.forecast.from), toPt(chart.forecast.to)]) : '',
    pacePath: chart.pace_end_usd !== null ? pathOf([toPt({ x: 0, usd: 0 }), toPt({ x: chart.days_total, usd: chart.pace_end_usd })]) : '',
    budgetY: chart.budget_usd !== null ? yOf(chart.budget_usd) : null,
    budgetPath: budgetPoints.length > 0 ? pathOf(budgetPoints) : '',
    budgetEnd: budgetPoints.length > 0 ? { usd: endLevel, y: yOf(endLevel) } : null,
    budgetMarks: steps.map((c) => ({ x: xOf(c.x), y: yOf(running ? runningAt(c.x) : Number(c.budget_after_usd)), change: c })),
    todayX: xOf(last.x),
    endX: xOf(chart.days_total),
    startX: xOf(0),
    todayDot: toPt(last),
  }
}
