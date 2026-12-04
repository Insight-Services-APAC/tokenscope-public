export interface ArrivalsToday {
  day: string
  from: string
  to: string
  received: number | null
  dropped: number | null
  stored: number | null
  difference: number | null
  status: 'measured' | 'partial' | 'unknown'
  reason: string | null
}

const fmt = (n: number): string => n.toLocaleString('en-US')

const UNKNOWN = 'could not be measured'

export function arrivalsTodayLine(a: ArrivalsToday): string {
  const received = a.received === null ? `rows received at the source ${UNKNOWN}` : `${fmt(a.received)} rows received at the source`
  const stored = a.stored === null ? `stored ${UNKNOWN}` : `${fmt(a.stored)} stored`
  const difference = a.difference === null ? `difference ${UNKNOWN}` : `difference ${fmt(a.difference)}`
  let line = `Today (UTC, ${a.day}): ${received}, ${stored}, ${difference}`
  if (a.reason) line += ` (${a.reason})`
  line += '.'
  if (a.dropped !== null && a.dropped > 0) line += ` The source recorded ${fmt(a.dropped)} rows dropped.`
  return line
}
