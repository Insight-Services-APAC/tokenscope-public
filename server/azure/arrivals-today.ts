import type { ArrivalsToday } from '../../shared/diagnostics/arrivals-today'
import type { SourceCoverage, SourceCoverageUnknownReason } from './dcr-metrics'
import type { StoredUsageArrival } from './reader'

export const ARRIVALS_TODAY_TIMEOUT_MS = 8_000
export const ARRIVALS_TODAY_BUDGET_MS = 9_000

const MINUTES_PER_DAY = 24 * 60

export function utcDayWindow(now: Date): { day: string; from: string; to: string; windowMinutes: number } {
  const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  const sinceMs = now.getTime() - start
  const windowMinutes = Math.min(MINUTES_PER_DAY, Math.max(1, Math.ceil(sinceMs / 60_000)))
  const from = new Date(start).toISOString()
  return { day: from.slice(0, 10), from, to: now.toISOString(), windowMinutes }
}

const SOURCE_REASON: Record<SourceCoverageUnknownReason, string> = {
  'no-config': 'no data collection rule is configured',
  forbidden: "the app may not read the data collection rule's metrics",
  'no-metric': 'the data collection rule reported no received-rows figure',
  'probe-timeout': 'the data collection rule did not answer in time',
  'probe-threw': 'the data collection rule could not be read',
}

export class StoredCountUnavailable extends Error {}

export interface MeasureArrivalsTodayDeps {
  now: Date
  readSource: (opts: { windowMinutes: number; timeoutMs: number }) => Promise<SourceCoverage>
  readStored: (opts: {
    windowMinutes: number
    settleMinutes: number
    storedWindowMinutes: number
    timeoutMs: number
  }) => Promise<StoredUsageArrival>
  timeoutMs?: number
  budgetMs?: number
}

type Outcome<T> = { ok: true; value: T } | { ok: false; timedOut: boolean; error: unknown }

async function bounded<T>(fn: () => Promise<T>, ms: number): Promise<Outcome<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      fn().then((value) => ({ ok: true as const, value })),
      new Promise<Outcome<T>>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, timedOut: true, error: null }), ms)
      }),
    ])
  } catch (error) {
    return { ok: false, timedOut: false, error }
  } finally {
    clearTimeout(timer)
  }
}

export async function measureArrivalsToday(deps: MeasureArrivalsTodayDeps): Promise<ArrivalsToday> {
  const timeoutMs = deps.timeoutMs ?? ARRIVALS_TODAY_TIMEOUT_MS
  const budgetMs = deps.budgetMs ?? ARRIVALS_TODAY_BUDGET_MS
  const { day, from, to, windowMinutes } = utcDayWindow(deps.now)

  const [source, stored] = await Promise.all([
    bounded(() => deps.readSource({ windowMinutes, timeoutMs }), budgetMs),
    bounded(
      () =>
        deps.readStored({
          windowMinutes,
          settleMinutes: 0,
          storedWindowMinutes: windowMinutes,
          timeoutMs,
        }),
      budgetMs,
    ),
  ])

  const reasons: string[] = []

  let received: number | null = null
  let dropped: number | null = null
  if (!source.ok) {
    reasons.push(
      `the source: ${source.timedOut ? SOURCE_REASON['probe-timeout'] : SOURCE_REASON['probe-threw']}`,
    )
  } else if (source.value.status === 'unknown' || source.value.rowsReceived === null) {
    reasons.push(`the source: ${SOURCE_REASON[source.value.reason ?? 'no-metric']}`)
  } else {
    received = source.value.rowsReceived
    dropped = source.value.rowsDropped
  }

  let storedRows: number | null = null
  if (stored.ok) {
    storedRows = stored.value.records
  } else if (stored.timedOut) {
    reasons.push('storage: the telemetry store did not answer in time')
  } else {
    reasons.push(
      `storage: ${stored.error instanceof StoredCountUnavailable ? stored.error.message : 'the telemetry store could not be read'}`,
    )
  }

  const measured = (received !== null ? 1 : 0) + (storedRows !== null ? 1 : 0)
  return {
    day,
    from,
    to,
    received,
    dropped,
    stored: storedRows,
    difference: received !== null && storedRows !== null ? received - storedRows : null,
    status: measured === 2 ? 'measured' : measured === 1 ? 'partial' : 'unknown',
    reason: reasons.length > 0 ? reasons.join('; ') : null,
  }
}
