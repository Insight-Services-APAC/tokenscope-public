export type FreshnessTier = 'fresh' | 'aging' | 'stale' | 'unknown'

export const FRESHNESS_FRESH_MAX_MINUTES = 60

export const FRESHNESS_AGING_MAX_MINUTES = 360

export const FRESHNESS_NEGATIVE_SKEW_TOLERANCE_MINUTES = 5

export function freshnessTier(minutes: number | null | undefined): FreshnessTier {
  if (minutes == null || !Number.isFinite(minutes)) return 'unknown'
  if (minutes < -FRESHNESS_NEGATIVE_SKEW_TOLERANCE_MINUTES) return 'unknown'
  if (minutes <= FRESHNESS_FRESH_MAX_MINUTES) return 'fresh'
  if (minutes <= FRESHNESS_AGING_MAX_MINUTES) return 'aging'
  return 'stale'
}

export function minutesAgoWords(mins: number): string {
  if (mins < 60) return `${mins} min ago`
  const hours = Math.floor(mins / 60)
  return hours < 48 ? `${hours} h ago` : `${Math.floor(hours / 24)} days ago`
}
