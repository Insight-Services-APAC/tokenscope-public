import { shiftUtcDay, utcMonthOf } from '#shared/reports/clock'

export function currentMonth(today: string): string {
  return utcMonthOf(today)
}

export function lastCompleteMonth(today: string): string {
  return utcMonthOf(shiftUtcDay(`${utcMonthOf(today)}-01`, -1))
}

export function currentQuarterRange(
  today: string,
  settledThrough: string,
): { from: string; to: string } | null {
  const year = today.slice(0, 4)
  const month = Number(today.slice(5, 7))
  const qStartMonth = Math.floor((month - 1) / 3) * 3 + 1
  const from = `${year}-${String(qStartMonth).padStart(2, '0')}-01`
  if (settledThrough < from) return null
  return { from, to: settledThrough }
}

export function trailingRange(settledThrough: string, days: number): { from: string; to: string } {
  return { from: shiftUtcDay(settledThrough, -(days - 1)), to: settledThrough }
}

export interface PeriodBounds {
  from: string | null
  to: string
}

export type BoundedPeriod = { month: string; from: null; to: null } | { month: null; from: string; to: string }

export function monthEnd(month: string): string {
  return shiftUtcDay(`${utcMonthOf(shiftUtcDay(`${month}-28`, 7))}-01`, -1)
}

// why(invariant): a month that reaches past the bounds is asked for as the days it shares with them, so no figure in the view counts a day outside them; a month wholly inside keeps the month key and its month-on-month comparison.
export function monthWithin(month: string, bounds: PeriodBounds): BoundedPeriod {
  const start = `${month}-01`
  const end = monthEnd(month)
  const from = bounds.from && bounds.from > start ? bounds.from : start
  const to = bounds.to < end ? bounds.to : end
  return from === start && to === end ? { month, from: null, to: null } : { month: null, from, to }
}

export function monthsWithin(bounds: PeriodBounds): string[] {
  const last = utcMonthOf(bounds.to)
  const out: string[] = []
  let m = utcMonthOf(bounds.from ?? bounds.to)
  while (m <= last) {
    out.push(m)
    m = utcMonthOf(shiftUtcDay(monthEnd(m), 1))
  }
  return out
}
