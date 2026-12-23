import { MEASURE_UNIT, type CampaignMeasure, type SeriesPoint } from '#shared/finops/campaigns'

const DAY_MS = 86_400_000

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS)
}

export function settledPoints(points: SeriesPoint[], through: string): SeriesPoint[] {
  return points.filter((p) => p.day <= through)
}

export interface Scale {
  min: number
  max: number
  ticks: number[]
}

const NICE_STEPS = [1, 2, 2.5, 5, 10]

export function niceStep(span: number, count: number): number {
  const raw = span / count
  const mag = 10 ** Math.floor(Math.log10(raw))
  const step = NICE_STEPS.find((s) => s * mag >= raw) ?? 10
  return step * mag
}

export function valueScale(measure: CampaignMeasure, values: (number | null)[]): Scale {
  const known = values.filter((v): v is number => v !== null && Number.isFinite(v))
  const share = MEASURE_UNIT[measure] === 'share'
  if (!known.length) return share ? { min: 0, max: 1, ticks: [0, 0.25, 0.5, 0.75, 1] } : { min: 0, max: 10, ticks: [0, 5, 10] }
  let lo = Math.min(...known)
  let hi = Math.max(...known)
  if (hi - lo < (share ? 0.1 : Math.max(1, hi * 0.1))) {
    const pad = share ? 0.05 : Math.max(0.5, hi * 0.05)
    lo -= pad
    hi += pad
  }
  const step = share ? Math.max(0.05, niceStep(hi - lo, 5)) : niceStep(hi - lo, 5)
  let min = Math.floor(lo / step) * step
  let max = Math.ceil(hi / step) * step
  if (share) {
    min = Math.max(0, min)
    max = Math.min(1, max)
  } else {
    min = Math.max(0, min)
  }
  const ticks: number[] = []
  for (let t = min; t <= max + step / 1000; t += step) ticks.push(Math.round(t / step) * step)
  return { min, max, ticks }
}

// why(invariant): a day with no value has no point, and most teams do not work weekends; the line runs across a weekend and a holiday beside it, and breaks where the values really stopped.
const BRIDGED_DAYS = 3

type DayValues<K extends string> = { day: string } & { [P in K]: number | null }

export function polylineRuns<K extends string>(
  points: readonly DayValues<K>[],
  key: K,
  x: (day: string) => number,
  y: (v: number) => number,
): string[] {
  const runs: string[][] = []
  let current: string[] = []
  let lastDay: string | null = null
  for (const p of points) {
    const v: number | null = p[key]
    if (v === null) continue
    if (lastDay !== null && daysBetween(lastDay, p.day) - 1 > BRIDGED_DAYS) {
      runs.push(current)
      current = []
    }
    lastDay = p.day
    current.push(`${x(p.day).toFixed(1)},${y(v).toFixed(1)}`)
  }
  if (current.length) runs.push(current)
  return runs.map((r) => r.join(' '))
}

export function lastKnown<K extends string>(points: readonly DayValues<K>[], key: K): { day: string; value: number } | null {
  for (let i = points.length - 1; i >= 0; i--) {
    const v: number | null = points[i]![key]
    if (v !== null) return { day: points[i]!.day, value: v }
  }
  return null
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`
}

export function separateLabels(a: number, b: number, gap: number): [number, number] {
  if (Math.abs(a - b) >= gap) return [a, b]
  const mid = (a + b) / 2
  return a <= b ? [mid - gap / 2, mid + gap / 2] : [mid + gap / 2, mid - gap / 2]
}
