import { shiftUtcDay, type ServerClock } from './clock'
import { isRealUtcDay } from '../schemas/activity'

export const FY_START_DEFAULT = 1
export const FY_START_ENV = 'NUXT_FY_START_MONTH'

const SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

export interface FinancialQuarter {
  from: string
  to: string
  label: string
  months: string
}

export interface FinancialCalendar {
  startMonth: number
  yearStart: string
  yearEnd: string
  yearLabel: string
  yearStartLabel: string
  quarter: FinancialQuarter
}

export function isFyStartMonth(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 12
}

export function monthLongName(month: number): string {
  return LONG[month - 1] ?? String(month)
}

function monthStart(year: number, month: number): string {
  const y = year + Math.floor((month - 1) / 12)
  const m = ((((month - 1) % 12) + 12) % 12) + 1
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-01`
}

function monthIndex(day: string): number {
  return Number(day.slice(5, 7))
}

// why(invariant): a financial year is named by the calendar year it ends in (a year from July 2026 to June 2027 is FY27); with the January default the year is the calendar year and is named by it, so every label reads as it did before the setting existed
export function resolveFinancialCalendar(today: string, startMonth: number): FinancialCalendar {
  const start = isFyStartMonth(startMonth) ? startMonth : FY_START_DEFAULT
  const year = Number(today.slice(0, 4))
  const month = monthIndex(today)
  const fyStartYear = month >= start ? year : year - 1
  const yearStart = monthStart(fyStartYear, start)
  const yearEnd = shiftUtcDay(monthStart(fyStartYear, start + 12), -1)
  const endYear = Number(yearEnd.slice(0, 4))
  const calendar = start === FY_START_DEFAULT
  const yearLabel = calendar ? yearEnd.slice(0, 4) : `FY${String(endYear % 100).padStart(2, '0')}`
  const offset = (month - start + 12) % 12
  const q = Math.floor(offset / 3)
  const qFrom = monthStart(fyStartYear, start + q * 3)
  const qTo = shiftUtcDay(monthStart(fyStartYear, start + q * 3 + 3), -1)
  const first = monthIndex(qFrom)
  const last = monthIndex(qTo)
  return {
    startMonth: start,
    yearStart,
    yearEnd,
    yearLabel,
    yearStartLabel: `${Number(yearStart.slice(8, 10))} ${SHORT[monthIndex(yearStart) - 1]}`,
    quarter: {
      from: qFrom,
      to: qTo,
      label: `Q${q + 1} ${yearLabel}`,
      months: `${SHORT[first - 1]} to ${SHORT[last - 1]}`,
    },
  }
}

export type ServerClockWithFinancial = ServerClock & { financial: FinancialCalendar }

export function withFinancialCalendar(clock: ServerClock, startMonth: number): ServerClockWithFinancial {
  return { ...clock, financial: resolveFinancialCalendar(clock.today, startMonth) }
}

export interface DayRange {
  from: string
  to: string
}

// why(invariant): a to-date range runs to the last settled day, and is absent while no day of the period has settled, so it is never inverted
function toDate(from: string, settledThrough: string): DayRange | null {
  return settledThrough < from ? null : { from, to: settledThrough }
}

export function quarterToDate(calendar: FinancialCalendar, settledThrough: string): DayRange | null {
  return toDate(calendar.quarter.from, settledThrough)
}

export function yearToDate(calendar: FinancialCalendar, settledThrough: string): DayRange | null {
  return toDate(calendar.yearStart, settledThrough)
}

// why(invariant): the quarters before the current one, newest first, are found by stepping back from the server's quarter start, so no screen reads a clock of its own
export function previousQuarters(calendar: FinancialCalendar, count: number): FinancialQuarter[] {
  const out: FinancialQuarter[] = []
  let from = calendar.quarter.from
  for (let i = 0; i < count; i++) {
    const q = resolveFinancialCalendar(shiftUtcDay(from, -1), calendar.startMonth).quarter
    out.push(q)
    from = q.from
  }
  return out
}

// why(invariant): a from/to range is named a quarter only when it is exactly one financial quarter of the configured year, so a short or longer span is never named whole
export function namedQuarter(from: string, to: string, startMonth: number): string | null {
  if (!isRealUtcDay(from) || !isRealUtcDay(to)) return null
  const q = resolveFinancialCalendar(from, startMonth).quarter
  return q.from === from && q.to === to ? q.label : null
}
