export function monthStartIso(now: Date = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString()
}

export function nextMonthStartIso(now: Date = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString()
}

export function isoWeekStartUtc(d: Date): Date {
  const day = d.getUTCDay()
  const offset = (day + 6) % 7
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - offset, 0, 0, 0, 0))
}

export interface IsoWindow {
  startIso: string
  endIso: string
}

export function monthToDateWindow(now: Date = new Date()): IsoWindow {
  return { startIso: monthStartIso(now), endIso: now.toISOString() }
}

export function calendarMonthWindow(now: Date = new Date()): IsoWindow {
  return { startIso: monthStartIso(now), endIso: nextMonthStartIso(now) }
}

export const MONTH_REGEX = /^\d{4}-(0[1-9]|1[0-2])$/

export function isValidMonth(month: string): boolean {
  return MONTH_REGEX.test(month)
}

export interface MonthRangeUtc {
  month: string
  monthStartUtc: Date
  nextMonthStartUtc: Date
  startIso: string
  endIso: string
}

export function monthRangeUtc(month: string): MonthRangeUtc {
  if (!isValidMonth(month)) {
    throw new Error(`monthRangeUtc: invalid month '${month}' — expected YYYY-MM`)
  }
  const year = Number(month.slice(0, 4))
  const mon = Number(month.slice(5, 7))
  const monthStartUtc = new Date(Date.UTC(year, mon - 1, 1))
  const nextMonthStartUtc = new Date(Date.UTC(year, mon, 1))
  return {
    month,
    monthStartUtc,
    nextMonthStartUtc,
    startIso: monthStartUtc.toISOString(),
    endIso: nextMonthStartUtc.toISOString(),
  }
}

export function monthKeyUtc(date: Date): string {
  const y = date.getUTCFullYear().toString().padStart(4, '0')
  const m = (date.getUTCMonth() + 1).toString().padStart(2, '0')
  return `${y}-${m}`
}

export function utcDayOfMonth(date: Date): number {
  return date.getUTCDate()
}

export function daysInMonthUtc(date: Date): number {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()
}
