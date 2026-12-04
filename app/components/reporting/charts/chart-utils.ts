import { fmtUtcDay } from '../../../composables/useFormat'
import { formatMonthWords } from '#shared/format/month-words'

// why(security): ECharts tooltips inject innerHTML and series names can come from provider output.
export function escapeHtml(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function categoryUnion(seriesData: ReadonlyArray<ReadonlyArray<{ x: string }>>): string[] {
  const set = new Set<string>()
  for (const arr of seriesData) for (const p of arr) set.add(p.x)
  return [...set].sort()
}

export function shortDay(x: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(x) ? fmtUtcDay(x) : x
}

export const TRAILING_MEAN_DAYS = 7

export function trailingMean(
  values: ReadonlyArray<number | null>,
  w: number,
): Array<number | null> {
  const out: Array<number | null> = []
  for (let i = 0; i < values.length; i++) {
    if (w < 1 || i < w - 1) {
      out.push(null)
      continue
    }
    let sum = 0
    let full = true
    for (let j = i - w + 1; j <= i; j++) {
      const v = values[j]
      if (v == null || !Number.isFinite(v)) {
        full = false
        break
      }
      sum += v
    }
    out.push(full ? sum / w : null)
  }
  return out
}

export function trailingRatioMean(
  numerators: ReadonlyArray<number>,
  denominators: ReadonlyArray<number>,
  w: number,
): Array<number | null> {
  const out: Array<number | null> = []
  for (let i = 0; i < numerators.length; i++) {
    if (w < 1 || i < w - 1) {
      out.push(null)
      continue
    }
    let num = 0
    let den = 0
    for (let j = i - w + 1; j <= i; j++) {
      num += numerators[j] ?? 0
      den += denominators[j] ?? 0
    }
    out.push(den > 0 ? num / den : null)
  }
  return out
}

export function isoWeekLabel(isoWeek: string): string {
  const m = /^(\d{4})-W(\d{2})$/.exec(isoWeek)
  if (!m) return isoWeek
  const jan4 = new Date(Date.UTC(Number(m[1]), 0, 4))
  const jan4Dow = (jan4.getUTCDay() + 6) % 7
  const week1Monday = jan4.getTime() - jan4Dow * 86_400_000
  const monday = new Date(week1Monday + (Number(m[2]) - 1) * 7 * 86_400_000)
  return formatMonthWords('en-US', { day: '2-digit', month: 'short', timeZone: 'UTC' }, monday)
}
