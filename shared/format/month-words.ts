import { dateTimeFormat } from './date-time-format'

export const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const

export function monthShort(month1: number): string | undefined {
  return MONTH_SHORT[month1 - 1]
}

// why(invariant): a UTC month 'YYYY-MM' (or a day or instant in it) as "Dec 2026"; null for anything else, so a caller shows no month rather than a wrong one.
export function monthYearWords(monthOrDay: string): string | null {
  const m = /^(\d{4})-(\d{2})(?:$|-)/.exec(monthOrDay)
  const word = m ? monthShort(Number(m[2])) : undefined
  return m && word ? `${word} ${m[1]}` : null
}

export function formatMonthWords(
  locale: string,
  options: Intl.DateTimeFormatOptions & { month: 'short' | 'long' },
  t: number | Date,
): string {
  // locale-ok: every caller names its locale (the pinned-locale ratchet checks them).
  const parts = dateTimeFormat(locale, options).formatToParts(t)
  if (options.month === 'long') return parts.map((p) => p.value).join('')
  const numeric = dateTimeFormat('en-US', {
    month: 'numeric',
    ...(options.timeZone ? { timeZone: options.timeZone } : {}),
  }).format(t)
  const word = monthShort(Number(numeric))
  return parts.map((p) => (p.type === 'month' && word ? word : p.value)).join('')
}

export function monthLongWords(monthOrDay: string, year = false): string {
  const m = /^(\d{4})-(\d{2})/.exec(monthOrDay)
  if (!m) return ''
  return dateTimeFormat('en-GB', { month: 'long', ...(year ? { year: 'numeric' as const } : {}), timeZone: 'UTC' }).format(
    Date.UTC(Number(m[1]), Number(m[2]) - 1, 1),
  )
}
