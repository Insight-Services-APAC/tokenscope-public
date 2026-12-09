import { dateTimeFormat } from './date-time-format'

export const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const

export function monthShort(month1: number): string | undefined {
  return MONTH_SHORT[month1 - 1]
}

export function formatMonthWords(
  locale: string,
  options: Intl.DateTimeFormatOptions & { month: 'short' },
  t: number | Date,
): string {
  // locale-ok: every caller names its locale (the pinned-locale ratchet checks them).
  const parts = dateTimeFormat(locale, options).formatToParts(t)
  const numeric = dateTimeFormat('en-US', {
    month: 'numeric',
    ...(options.timeZone ? { timeZone: options.timeZone } : {}),
  }).format(t)
  const word = monthShort(Number(numeric))
  return parts.map((p) => (p.type === 'month' && word ? word : p.value)).join('')
}
