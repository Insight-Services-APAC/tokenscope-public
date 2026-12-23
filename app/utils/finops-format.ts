import { codexLowerBoundUsd } from '#shared/usage/openai-surface'
import type { UsdRange } from '#shared/finops/levers'
import type { LicenceLeverRow, LicenceUnavailable } from '#shared/finops/opportunities'
import { monthShort } from '#shared/format/month-words'

export function usdWhole(n: number): string {
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })
}

// why(invariant): a figure that leaves out usage with no price is a floor: rounded down, never up past what is known, and never "at least $0"
export function usdWholeOrFloor(n: number, lowerBound: boolean | undefined): string {
  if (!lowerBound) return usdWhole(n)
  if (n >= 1) return `at least ${usdWhole(Math.floor(n))}`
  const floor = codexLowerBoundUsd(n)
  return floor === 0 ? 'Unknown' : `at least ${usdCents(floor)}`
}

export function formatRange(r: UsdRange | null | undefined): string {
  if (!r) return 'Not available'
  if (r.high <= 0) return '$0'
  return `${usdWhole(r.low)} to ${usdWhole(r.high)}`
}

export function formatPct(v: number | null): string {
  if (v === null) return 'No data'
  return `${(v * 100).toFixed(v < 0.1 ? 1 : 0)}%`
}

export function formatDay(day: string | null): string {
  if (!day) return ''
  const [y, m, d] = day.split('-')
  return `${Number(d)} ${monthShort(Number(m)) ?? m} ${y}`
}

export const TONE_CLASS: Record<'green' | 'amber' | 'red', string> = {
  green: 'bg-rag-green/10 text-rag-green',
  amber: 'bg-rag-amber/10 text-rag-amber',
  red: 'bg-rag-red/10 text-rag-red',
}

export const TONE_WORD: Record<'green' | 'amber' | 'red', string> = {
  green: 'Green',
  amber: 'Amber',
  red: 'Red',
}

export function formatDayShort(day: string | null): string {
  if (!day) return ''
  const [, m, d] = day.split('-')
  return `${Number(d)} ${monthShort(Number(m)) ?? m}`
}

export function usdCents(n: number): string {
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

export function usdAbout(n: number): string {
  const step = n >= 1000 ? 100 : 10
  return usdWhole(Math.round(n / step) * step)
}

export interface LicenceStatus {
  text: string
  place: { label: string; to: string } | null
}

const SEAT_PRICE_PLACE: Record<LicenceLeverRow['lever'], { label: string; to: string }> = {
  'github-copilot-seats': { label: 'Admin, Provider governance, Copilot rate plans', to: '/admin/policies/provider-governance' },
  'm365-copilot-seats': { label: 'Admin, Rate cards', to: '/admin/rate-cards' },
}

const UNAVAILABLE_TEXT: Record<LicenceUnavailable, string> = {
  off: 'Microsoft 365 is not turned on',
  'not-connected': 'Microsoft 365 is not connected',
  'not-read': 'Seat list not read yet',
}

// why(invariant): a licence row with no range says why, so an unpriced or unread seat list never reads as a saving of nothing.
export function licenceStatus(l: LicenceLeverRow): LicenceStatus | null {
  if (l.unavailable) return { text: UNAVAILABLE_TEXT[l.unavailable], place: null }
  if (l.range) return null
  if (l.idleSeats === null) return { text: 'Idle seats not counted: the tenant hides names in its usage reports', place: null }
  return { text: 'No seat price.', place: SEAT_PRICE_PLACE[l.lever] }
}
