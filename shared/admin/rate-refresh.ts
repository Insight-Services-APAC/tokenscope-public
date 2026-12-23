export const RATE_REFRESH_FACTOR = 2
export const RATE_REFRESH_STALE_DAYS = 14

export type RateRefreshFailure = 'unreachable' | 'unreadable' | 'invalid'
export type RateRefreshHeldReason = 'not-positive' | 'moved'

export const RATE_REFRESH_FAILURE_WORDS: Record<RateRefreshFailure, string> = {
  unreachable: 'could not reach the source',
  unreadable: 'file unreadable',
  invalid: "the file didn't have the prices we expect",
}

export type RateRefreshStatus =
  | { kind: 'off' }
  | { kind: 'never' }
  | { kind: 'refreshed'; at: string }
  | { kind: 'failed'; at: string; reason: RateRefreshFailure; refreshed_before: boolean }
  | { kind: 'stale'; since: string; reason: RateRefreshFailure | null }

export interface RateRefreshHeldChange {
  id: string
  model: string
  unit: string
  old_cost_usd: string | null
  proposed_cost_usd: string
  reason: RateRefreshHeldReason
}

export interface RateRefreshListPrices {
  current: boolean
  as_of: string
  prices: { model: string; unit: string; cost: string }[]
}

export interface RateCardRefresh {
  reference_only: boolean
  status: RateRefreshStatus | null
  list: RateRefreshListPrices | null
  held: RateRefreshHeldChange[]
}

export interface RateRefreshFacts {
  on: boolean
  now: string
  lastSuccessAt: string | null
  lastFailureAt: string | null
  lastFailureReason: RateRefreshFailure | null
}

const STALE_MS = RATE_REFRESH_STALE_DAYS * 86_400_000

const ageMs = (f: RateRefreshFacts, at: string) => Date.parse(f.now) - Date.parse(at)

export function rateRefreshStatus(f: RateRefreshFacts): RateRefreshStatus {
  if (!f.on) return { kind: 'off' }
  const ok = f.lastSuccessAt
  const failure =
    f.lastFailureAt && f.lastFailureReason && (!ok || Date.parse(f.lastFailureAt) > Date.parse(ok))
      ? { at: f.lastFailureAt, reason: f.lastFailureReason }
      : null
  if (ok && ageMs(f, ok) > STALE_MS) return { kind: 'stale', since: ok, reason: failure?.reason ?? null }
  if (failure) return { kind: 'failed', ...failure, refreshed_before: ok !== null }
  return ok ? { kind: 'refreshed', at: ok } : { kind: 'never' }
}

// why(invariant): "now" is said of a list price only while the latest refresh worked and is under the stale limit; any doubt dates the price instead.
export function listPricesAreCurrent(f: RateRefreshFacts): boolean {
  const s = rateRefreshStatus(f)
  return s.kind === 'refreshed' && ageMs(f, s.at) < STALE_MS
}
