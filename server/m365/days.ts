import { createHash } from 'node:crypto'

export const M365_SETTLE_DAYS = 2
export const M365_MISSING_RETRY_DAYS = 14
export const M365_TRAILING_DAYS = 7
export const M365_FIRST_PULL_DAYS = 30
export const M365_BACKFILL_DAYS_PER_RUN = 92
export const M365_BACKFILL_MAX_DAYS = 396
export const M365_MAX_DAYS_PER_RUN = 120
// why(provider): one bad day is passed over; this many failures in a row are Microsoft not answering, so the run stops.
export const M365_FAILURES_IN_A_ROW_STOP = 5

export type DayState = 'provisional' | 'complete' | 'missing' | 'unavailable'

export interface HeldDay {
  day: string
  state: DayState
  firstMissingAt: string | null
}

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

export const daysInRange = (from: string, to: string): number => Math.max(0, (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1)

export function isSettled(day: string, today: string): boolean {
  return addDays(day, M365_SETTLE_DAYS + 1) <= today
}

export function daysToPull(
  today: string,
  held: readonly HeldDay[],
  nowMs: number,
  backfill: { from: string; to: string } | null = null,
): string[] {
  const yesterday = addDays(today, -1)
  const want = new Set<string>()
  const heldBy = new Map(held.map((h) => [h.day, h]))
  const newest = held.reduce<string | null>((m, h) => (m === null || h.day > m ? h.day : m), null)

  const from = newest === null ? addDays(today, -M365_FIRST_PULL_DAYS) : addDays(newest, 1)
  for (let d = from; d <= yesterday; d = addDays(d, 1)) want.add(d)
  for (let i = 1; i <= M365_TRAILING_DAYS; i++) want.add(addDays(today, -i))

  // why(invariant): a day whose read failed leaves no row, so any day of the first pull's window without one is asked again, however old it is by now.
  for (let i = 1; i <= M365_FIRST_PULL_DAYS; i++) if (!heldBy.has(addDays(today, -i))) want.add(addDays(today, -i))

  for (const h of held) {
    if (h.state === 'provisional') want.add(h.day)
    if (h.state === 'missing' && withinRetry(h.firstMissingAt, nowMs)) want.add(h.day)
  }

  if (backfill) {
    let taken = 0
    const to = backfill.to < yesterday ? backfill.to : yesterday
    for (let d = to; d >= backfill.from && taken < M365_BACKFILL_DAYS_PER_RUN; d = addDays(d, -1)) {
      if (!heldBy.has(d)) {
        want.add(d)
        taken++
      }
    }
  }

  return [...want]
    .filter((d) => d <= yesterday)
    .filter((d) => heldBy.get(d)?.state !== 'complete' || d >= addDays(today, -M365_TRAILING_DAYS))
    .filter((d) => heldBy.get(d)?.state !== 'unavailable')
    .sort()
    .reverse()
    .slice(0, M365_MAX_DAYS_PER_RUN)
}

export function expiredMissingDays(held: readonly HeldDay[], nowMs: number): string[] {
  return held.filter((h) => h.state === 'missing' && !withinRetry(h.firstMissingAt, nowMs)).map((h) => h.day).sort()
}

export function withinRetry(firstMissingAt: string | null, nowMs: number): boolean {
  if (firstMissingAt === null) return true
  return nowMs - Date.parse(firstMissingAt) < M365_MISSING_RETRY_DAYS * 86_400_000
}

export function rowsHash(rows: ReadonlyArray<{ serviceId: string; consumedQuantity: number }>): string {
  const lines = rows.map((r) => `${r.serviceId}\u0000${r.consumedQuantity}`).sort()
  return createHash('sha256').update(lines.join('\n')).digest('hex')
}

export function answeredState(
  day: string,
  today: string,
  hash: string,
  previous: { pullHash: string | null; agreeCount: number } | null,
): { state: DayState; agreeCount: number } {
  const agreeCount = previous && previous.pullHash === hash ? previous.agreeCount + 1 : 1
  return { state: isSettled(day, today) && agreeCount >= 2 ? 'complete' : 'provisional', agreeCount }
}

export function missingState(
  held: HeldDay | undefined,
  nowMs: number,
): { state: DayState; firstMissingAt: string } | null {
  if (held && (held.state === 'provisional' || held.state === 'complete')) return null
  const firstMissingAt = held?.firstMissingAt ?? new Date(nowMs).toISOString()
  return { state: withinRetry(firstMissingAt, nowMs) ? 'missing' : 'unavailable', firstMissingAt }
}
