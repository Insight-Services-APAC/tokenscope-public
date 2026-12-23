import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { resolveServerClock } from '../../shared/reports/clock'
import { applyListPrices, recordRefreshFailure } from '../rate-refresh/cards'
import { fetchListPrices, RateRefreshError, rateRefreshOn, type ListPrice } from '../rate-refresh/source'

export interface RateRefreshResult {
  skipped?: 'off'
  modelsRead?: number
  cardsWritten?: number
  rowsWritten?: number
  pricesHeld?: number
  modelsDropped?: number
}

export async function runRateRefresh(
  db: PostgresJsDatabase<typeof schema>,
  opts: { now?: Date; env?: NodeJS.ProcessEnv } = {},
): Promise<RateRefreshResult> {
  if (!rateRefreshOn(opts.env)) return { skipped: 'off' }
  const clock = resolveServerClock(opts.now ?? new Date())
  let prices: ListPrice[]
  try {
    prices = await fetchListPrices(opts.env)
  } catch (err) {
    // why(invariant): the failure is stored for the Rate cards page and thrown again, so the run reads as failed in Workers and Health.
    if (err instanceof RateRefreshError) await recordRefreshFailure(db, err.reason, clock)
    throw err
  }
  return { ...(await applyListPrices(db, prices, clock)) }
}
