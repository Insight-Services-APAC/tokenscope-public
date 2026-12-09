
// why(invariant): the warning opens this many UTC days before the last budget day, on the page and in the Inbox alike.
export const BUDGET_END_WARN_DAYS = 14

export interface BudgetEndFacts {
  today: string
  lastBudgetDay: string | null
  openEnded: boolean
  projectLastDay: string | null
  projectEnded: boolean
  acknowledgedDay: string | null
}

export interface BudgetEndState {
  lastBudgetDay: string
  projectLastDay: string
  daysLeft: number
}

const dayNumber = (day: string): number => Math.round(Date.parse(`${day}T00:00:00.000Z`) / 86_400_000)

export function utcDaysBetween(from: string, to: string): number {
  return dayNumber(to) - dayNumber(from)
}

// why(invariant): one rule for the worker and the project page, so the Inbox line and the page alert open and close together.
export function budgetEndsWithNothingAfter(f: BudgetEndFacts): BudgetEndState | null {
  if (f.projectEnded || f.openEnded || f.lastBudgetDay === null) return null
  if (f.acknowledgedDay === f.lastBudgetDay) return null
  // why(invariant): a project with no end date is not warned about; the alert is about a budget that stops short of a known end.
  if (f.projectLastDay === null || f.projectLastDay <= f.lastBudgetDay) return null
  const daysLeft = utcDaysBetween(f.today, f.lastBudgetDay)
  if (daysLeft > BUDGET_END_WARN_DAYS) return null
  return { lastBudgetDay: f.lastBudgetDay, projectLastDay: f.projectLastDay, daysLeft }
}

const daysInMonth = (y: number, m0: number): number => new Date(Date.UTC(y, m0 + 1, 0)).getUTCDate()
const dayMs = (day: string): number => Date.parse(`${day}T00:00:00.000Z`)

// why(invariant): a stretch of UTC days counts each calendar month by the share of it covered, so a whole month is 1 and a half month 0.5, whatever the month's length.
export function monthsSpanned(fromDay: string, untilDay: string): number {
  let months = 0
  let cursor = dayMs(fromDay)
  const end = dayMs(untilDay)
  while (cursor < end) {
    const d = new Date(cursor)
    const dim = daysInMonth(d.getUTCFullYear(), d.getUTCMonth())
    const monthEnd = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)
    const stop = Math.min(end, monthEnd)
    months += (stop - cursor) / 86_400_000 / dim
    cursor = stop
  }
  return months
}

export interface RenewalTerms {
  monthlyUsd: number
  totalUsd: number
  months: number
}

// why(invariant): a budget is a period total, so renewing is the last budget's per-month rate (its total, top-ups included, over its months) times the months renewed.
export function renewalTerms(last: { totalUsd: number; fromDay: string; untilDay: string }, renew: { fromDay: string; untilDay: string }): RenewalTerms | null {
  const lastMonths = monthsSpanned(last.fromDay, last.untilDay)
  const months = monthsSpanned(renew.fromDay, renew.untilDay)
  if (!(lastMonths > 0) || !(months > 0)) return null
  const rate = last.totalUsd / lastMonths
  return { monthlyUsd: Math.round(rate * 100) / 100, totalUsd: Math.round(rate * months * 100) / 100, months }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// why(invariant): months are named in UTC from the period's first day and last included day, with the year only when the period crosses one.
export function monthsWords(from: string, lastDay: string): string {
  const name = (d: string, year: boolean): string => `${MONTHS[Number(d.slice(5, 7)) - 1]}${year ? ` ${d.slice(0, 4)}` : ''}`
  const crosses = from.slice(0, 4) !== lastDay.slice(0, 4)
  const a = name(from, crosses)
  const b = name(lastDay, crosses)
  return a === b ? a : `${a} to ${b}`
}

export function dayWords(day: string): string {
  return `${Number(day.slice(8, 10))} ${MONTHS[Number(day.slice(5, 7)) - 1]} ${day.slice(0, 4)}`
}

export function budgetEndLine(projectName: string, lastBudgetDay: string): string {
  return `${projectName}'s budget ends on ${dayWords(lastBudgetDay)} and nothing follows it.`
}
