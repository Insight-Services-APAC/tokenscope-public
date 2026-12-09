import { dateTimeFormat } from '#shared/format/date-time-format'
import { formatMonthWords } from '#shared/format/month-words'
import type { UsageFreshness } from '#shared/reports/types'

function dayKey(t: number, timeZone: string): string {
  return dateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone }).format(t)
}

export function usageLateText(f: UsageFreshness | null | undefined, timeZone: string): string | null {
  if (!f?.late || !f.countedThrough) return null
  const t = Date.parse(f.countedThrough)
  const now = Date.parse(f.now)
  if (!Number.isFinite(t) || !Number.isFinite(now)) return null
  const time = dateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone }).format(t)
  const when =
    dayKey(t, timeZone) === dayKey(now, timeZone)
      ? time
      : `${formatMonthWords('en-GB', { day: 'numeric', month: 'short', timeZone }, t)}, ${time}`
  return `Usage is counted up to ${when}. The next update is late.`
}
