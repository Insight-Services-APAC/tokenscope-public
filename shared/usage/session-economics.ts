// why(invariant): a median and a p90 of fewer sessions than this say nothing about "typical"; the Usage page and the session drawer both stay silent below it.
export const ECON_MIN_SESSIONS = 5

// why(invariant): cache writes "dominate" when they are at least half of what the session cost; below that the cache-TTL advice would send the reader after the wrong lane.
export const CACHE_WRITE_DOMINATES_SHARE = 0.5

export type TypicalPosition = 'above-p90' | 'above-median' | 'at-or-below-median'

export function typicalPosition(costUsd: number, medianUsd: number, p90Usd: number): TypicalPosition {
  if (costUsd >= p90Usd && p90Usd > medianUsd) return 'above-p90'
  if (costUsd > medianUsd) return 'above-median'
  return 'at-or-below-median'
}
