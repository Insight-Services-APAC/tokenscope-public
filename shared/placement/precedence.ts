import type { PlacementStep } from './placement-check'

export const PLACEMENT_PRECEDENCE: ReadonlyArray<{ step: PlacementStep; text: string }> = [
  { step: 'unit-rule', text: 'A rule that names a Business Unit, when their directory profile matches it (set on a region page).' },
  { step: 'chain-unit', text: 'A Business Unit owner above them in their manager chain, when that owner owns exactly one Business Unit.' },
  { step: 'chain-region', text: 'A Region leader above them in their manager chain, which puts them in that region.' },
  { step: 'region-rule', text: 'A region rule, when their directory profile matches it (the Rules tab).' },
]

export const PLACEMENT_PRECEDENCE_FALLBACK =
  'With none of these, a first sign-in lands in the default region\'s Unplaced unit. Someone first seen on a bill lands in their billing region\'s Unplaced unit when it is known, otherwise in Not in a region.'

export const PLACEMENT_STALE_AFTER_HOURS = 48

const CADENCE_DAYS: Readonly<Record<string, number>> = { week: 7, month: 31 }

export function placementStaleAfterHours(cadence: string | null | undefined): number {
  const days = cadence ? CADENCE_DAYS[cadence] : undefined
  return days ? days * 24 + PLACEMENT_STALE_AFTER_HOURS : PLACEMENT_STALE_AFTER_HOURS
}

export interface PlacementClocks {
  startedAt: string | null
  lastRunAt: string | null
  cadence: 'week' | 'month' | null
  now: string
}

const CADENCE_WORD = { week: 'weekly', month: 'monthly' } as const

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function dayMonth(iso: string): string {
  const d = new Date(iso)
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`
}

export function placementClocksWords(c: PlacementClocks, ago: (iso: string, now: string) => string): string {
  const cycle = c.startedAt
    ? `Full directory check started ${dayMonth(c.startedAt)}${c.cadence ? ` (${CADENCE_WORD[c.cadence]})` : ''}.`
    : 'No full directory check has run yet.'
  const run = c.lastRunAt ? `Last run ${ago(c.lastRunAt, c.now)}.` : 'The check has never run.'
  return `${cycle} ${run}`
}

export function placementReadIsStale(
  startedAt: string | null,
  now: string,
  staleAfterHours: number = PLACEMENT_STALE_AFTER_HOURS,
): boolean {
  if (!startedAt) return true
  const age = Date.parse(now) - Date.parse(startedAt)
  return !(age <= staleAfterHours * 3_600_000)
}

export const PLACEMENT_WORKER_QUIET_HOURS = 48

export type PlacementStaleReason = 'no-check' | 'cycle-old' | 'worker-quiet'

export function placementStaleReason(i: {
  startedAt: string | null
  lastRunAt: string | null
  now: string
  cadence: string | null | undefined
}): PlacementStaleReason | null {
  if (!i.startedAt) return 'no-check'
  if (placementReadIsStale(i.startedAt, i.now, placementStaleAfterHours(i.cadence))) return 'cycle-old'
  if (i.cadence) {
    const quiet = !i.lastRunAt || !(Date.parse(i.now) - Date.parse(i.lastRunAt) <= PLACEMENT_WORKER_QUIET_HOURS * 3_600_000)
    if (quiet) return 'worker-quiet'
  }
  return null
}

export interface PlacementFreshness {
  startedAt: string | null
  rosterReadAt?: string | null
  lastRunAt?: string | null
  readCadence?: 'week' | 'month' | null
  remaining: number
  failed: number
  complete: boolean
  now: string
  stale: boolean
  topSet?: boolean
  staleReason?: PlacementStaleReason | null
  staleAfterHours: number
}
