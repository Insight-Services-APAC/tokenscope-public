export interface ServerClock {
  now: string
  today: string
  settledThrough: string
}

const DAY_MS = 86_400_000

function dayMs(day: string): number {
  const ms = Date.parse(`${day}T00:00:00.000Z`)
  if (Number.isNaN(ms)) throw new Error(`not a YYYY-MM-DD UTC day: ${day}`)
  return ms
}

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

export function shiftUtcDay(day: string, days: number): string {
  return utcDay(dayMs(day) + days * DAY_MS)
}

export function resolveServerClock(now: Date): ServerClock {
  const iso = now.toISOString()
  const today = iso.slice(0, 10)
  return { now: iso, today, settledThrough: shiftUtcDay(today, -1) }
}

export function utcMonthOf(day: string): string {
  return day.slice(0, 7)
}

export function utcDayOfMonth(day: string): number {
  return Number(day.slice(8, 10))
}

export function utcDaysInMonth(day: string): number {
  const y = Number(day.slice(0, 4))
  const m = Number(day.slice(5, 7))
  return new Date(Date.UTC(y, m, 0)).getUTCDate()
}

export function utcWeekStart(day: string): string {
  const dow = new Date(dayMs(day)).getUTCDay()
  return shiftUtcDay(day, -((dow + 6) % 7))
}

export function utcMonthEnd(day: string): string {
  return `${utcMonthOf(day)}-${String(utcDaysInMonth(day)).padStart(2, '0')}`
}

// why(invariant): the first instant of the UTC month holding a day, from which a budget change made that day takes effect; a day that is not a real UTC day throws rather than cut a range at a wrong month.
export function utcMonthStartOf(instant: string): string {
  return utcMonthStartInstant(utcDay(Date.parse(instant)))
}

export function utcMonthStartInstant(day: string): string {
  dayMs(day)
  return `${utcMonthOf(day)}-01T00:00:00.000Z`
}
