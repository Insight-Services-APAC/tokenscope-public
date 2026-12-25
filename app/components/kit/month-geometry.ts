import type { OutlookChart } from '#shared/schemas/project-outlook'
import { buildOutlookGeometry } from '../projects/outlook-geometry'
import { moneyScale } from './scale'

export const MONTH_WIDTH = 1000
export const MONTH_HEIGHT = 200

export interface MonthLineInput {
  days: readonly number[]
  daysInMonth: number
  partialLast: boolean
  forecast: number | null
  budget: number | null
  previous: readonly number[] | null
}

export const running = (days: readonly number[]): number[] => {
  let sum = 0
  return days.map((d) => (sum += d))
}

export function monthLineGeometry(input: MonthLineInput) {
  const total = running(input.days)
  const past = input.previous ? running(input.previous) : []
  const actual = [{ x: 0, usd: 0, partial: false }, ...total.map((usd, i) => ({ x: i + 1, usd, partial: input.partialLast && i === total.length - 1 }))]
  const end = actual[actual.length - 1]!
  const chart: OutlookChart = {
    frame_kind: 'month',
    days_total: input.daysInMonth,
    actual,
    pace_end_usd: null,
    forecast: input.forecast === null ? null : { from: { x: end.x, usd: end.usd }, to: { x: input.daysInMonth, usd: input.forecast } },
    budget_usd: input.budget,
    labels: { start: '', today: '', end: '' },
    aria_label: '',
    table: [],
  }
  const scale = moneyScale(Math.max(input.budget ?? 0, input.forecast ?? 0, end.usd, past.at(-1) ?? 0))
  const g = buildOutlookGeometry(chart, { width: MONTH_WIDTH, height: MONTH_HEIGHT, left: 0, right: 0, top: 0, bottom: 0, yMax: scale.top })
  const x = (day: number) => (Math.min(day, input.daysInMonth) / input.daysInMonth) * MONTH_WIDTH
  const y = (usd: number) => MONTH_HEIGHT - (usd / g.yMax) * MONTH_HEIGHT
  const previousPath = past.map((usd, i) => `${i === 0 ? 'M' : 'L'}${x(i + 1).toFixed(1)},${y(usd).toFixed(1)}`).join(' ')
  const ticks = scale.ticks.map((value) => ({ value, y: y(value) }))
  return { ...g, ticks, total, past, previousPath, xPct: (day: number) => (x(day) / MONTH_WIDTH) * 100, yPct: (usd: number) => (y(usd) / MONTH_HEIGHT) * 100 }
}
