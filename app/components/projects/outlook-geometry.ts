import type { OutlookChart } from '#shared/schemas/project-outlook'
import { niceCeil } from '../ai-budget/chart-geometry'

export interface OutlookLayout {
  width: number
  height: number
  left: number
  right: number
  top: number
  bottom: number
}

export interface OutlookGeometry {
  yMax: number
  ticks: { value: number; y: number }[]
  settledPath: string
  partialPath: string
  forecastPath: string
  pacePath: string
  budgetY: number | null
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
  const yMax = niceCeil(Math.max(chart.budget_usd ?? 0, chart.forecast?.to.usd ?? 0, last.usd, chart.pace_end_usd ?? 0))
  const xOf = (x: number) => layout.left + (chart.days_total > 0 ? (x / chart.days_total) * plotW : 0)
  const yOf = (v: number) => layout.top + plotH - (v / yMax) * plotH
  const settled = chart.actual.filter((p) => !p.partial)
  const partial = chart.actual.filter((p) => p.partial)
  const settledEnd = settled[settled.length - 1]
  const toPt = (p: { x: number; usd: number }) => ({ x: xOf(p.x), y: yOf(p.usd) })
  return {
    yMax,
    ticks: [0, 1, 2, 3, 4].map((i) => ({ value: (yMax / 4) * i, y: yOf((yMax / 4) * i) })),
    settledPath: settled.length > 1 ? pathOf(settled.map(toPt)) : '',
    partialPath: settledEnd && partial.length > 0 ? pathOf([settledEnd, ...partial].map(toPt)) : '',
    forecastPath: chart.forecast ? pathOf([toPt(chart.forecast.from), toPt(chart.forecast.to)]) : '',
    pacePath: chart.pace_end_usd !== null ? pathOf([toPt({ x: 0, usd: 0 }), toPt({ x: chart.days_total, usd: chart.pace_end_usd })]) : '',
    budgetY: chart.budget_usd !== null ? yOf(chart.budget_usd) : null,
    todayX: xOf(last.x),
    endX: xOf(chart.days_total),
    startX: xOf(0),
    todayDot: toPt(last),
  }
}
