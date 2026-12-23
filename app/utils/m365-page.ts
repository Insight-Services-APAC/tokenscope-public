import type { MicrosoftCreditDay, MicrosoftCreditMarker, MicrosoftSeatRow } from '#shared/reports/microsoft-page'
import { niceStep } from './finops-campaign-chart'
import { formatDayShort } from './finops-format'

export function compactCredits(n: number): string {
  if (n > 0 && n < 1) return '<1'
  if (n < 1000) return String(Math.round(n))
  return n.toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: 1 })
}

export function peopleDaysMissing(n: number): string {
  return `${n} ${n === 1 ? 'day of the month has' : 'days of the month have'} no credits per person from Microsoft, so the real figures may be higher.`
}

export function unitPrice(n: number): string {
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 6 })
}

export function sharePct(part: number, whole: number): string | null {
  if (whole <= 0) return null
  const pct = Math.round((part / whole) * 100)
  if (pct === 0 && part > 0) return '<1%'
  if (pct === 100 && part < whole) return '99%'
  return `${pct}%`
}

export function zeroScale(values: readonly (number | null)[], steps = 3): { max: number; ticks: number[] } {
  const top = Math.max(1, ...values.map((v) => v ?? 0))
  const step = Math.max(1, Math.ceil(niceStep(top, steps)))
  const count = Math.ceil(top / step)
  return { max: count * step, ticks: Array.from({ length: count + 1 }, (_, i) => i * step) }
}

export interface ShownSeatRow {
  row: MicrosoftSeatRow
  depth: number
  under: string | null
  opens: boolean
}

export function shownSeatRows(rows: readonly MicrosoftSeatRow[], open: ReadonlySet<string>, depth = 0, under: string | null = null): ShownSeatRow[] {
  return rows.flatMap((row) => {
    const opens = row.kind === 'unit' && row.children.length > 0
    const own = { row, depth, under, opens }
    return opens && open.has(row.key) ? [own, ...shownSeatRows(row.children, open, depth + 1, row.name)] : [own]
  })
}

export interface MarkerFlag {
  n: number
  day: string
  index: number
  lane: number
  titles: string[]
}

const FLAG_CLEAR_DAYS = 4

// why(invariant): flags closer than this many days would cover each other on a phone, so each takes the lowest row where the flag before it is clear; at most this many rows are ever needed.
export function markerFlags(days: readonly MicrosoftCreditDay[], markers: readonly MicrosoftCreditMarker[]): MarkerFlag[] {
  const titles = new Map<string, string[]>()
  for (const m of markers) titles.set(m.day, [...(titles.get(m.day) ?? []), m.title])
  const lastInLane: number[] = []
  const flags: MarkerFlag[] = []
  days.forEach((d, index) => {
    const here = titles.get(d.day)
    if (!here) return
    const free = lastInLane.findIndex((last) => index - last >= FLAG_CLEAR_DAYS)
    const lane = free === -1 ? lastInLane.length : free
    lastInLane[lane] = index
    flags.push({ n: flags.length + 1, day: d.day, index, lane, titles: here })
  })
  return flags
}

const NAMED_GAPS = 3

export function gapSentence(days: readonly MicrosoftCreditDay[]): string | null {
  const gaps: { from: string; to: string }[] = []
  let missing = 0
  days.forEach((d, i) => {
    if (d.credits !== null) return
    missing++
    if (i > 0 && days[i - 1]!.credits === null) gaps[gaps.length - 1]!.to = d.day
    else gaps.push({ from: d.day, to: d.day })
  })
  if (!missing) return null
  const named = gaps.slice(0, NAMED_GAPS).map((g) => (g.from === g.to ? formatDayShort(g.from) : `${formatDayShort(g.from)} to ${formatDayShort(g.to)}`))
  const rest = gaps.length > NAMED_GAPS ? ' and others' : ''
  return `Microsoft has given no figure for ${missing} of these ${days.length} days (${named.join(', ')}${rest}). ${missing === 1 ? 'It is a gap, not a zero.' : 'They are gaps, not zeros.'}`
}
