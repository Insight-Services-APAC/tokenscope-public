import { and, asc, eq, isNull, sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { rateRefreshHeld, rateRefreshStatus } from '../../drizzle/schema'
import {
  listPricesAreCurrent,
  rateRefreshStatus as statusOf,
  type RateCardRefresh,
  type RateRefreshFacts,
} from '../../shared/admin/rate-refresh'
import type { ServerClock } from '../../shared/reports/clock'
import { storedListPrices } from './cards'
import { scopeIsRateCardPriced } from '../admin/rate-card-scope'
import { RATE_REFRESH_SCOPES, rateRefreshOn } from './source'

// why(invariant): the list counts held prices only on a card whose lines panel shows them, so both ask this one question of the card (alias rc).
export function refreshableCard(now: string): SQL {
  return sql`(rc.retired_at IS NULL AND rc.basis = 'list' AND rc.effective @> ${now}::timestamptz)`
}

const refreshed = (scope: string) => RATE_REFRESH_SCOPES.includes(scope)

// why(provider): a held price on a reference-only card changes no cost, so nobody is asked to look at it.
export const heldNeedsALook = (scope: string) => refreshed(scope) && scopeIsRateCardPriced(scope)

// why(rbac): Admin only; the caller checks the role before asking.
export async function readCardRefresh(
  tx: PostgresJsDatabase<typeof schema>,
  card: { scope: string; refreshable: boolean; handSetModels: ReadonlySet<string> },
  clock: ServerClock,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RateCardRefresh> {
  const out: RateCardRefresh = { reference_only: refreshed(card.scope) && !scopeIsRateCardPriced(card.scope), status: null, list: null, held: [] }
  if (!card.refreshable || !refreshed(card.scope)) return out

  const [row] = await tx.select().from(rateRefreshStatus).where(eq(rateRefreshStatus.id, 1))
  const facts: RateRefreshFacts = {
    on: rateRefreshOn(env),
    now: clock.now,
    lastSuccessAt: row?.lastSuccessAt?.toISOString() ?? null,
    lastFailureAt: row?.lastFailureAt?.toISOString() ?? null,
    lastFailureReason: (row?.lastFailureReason ?? null) as RateRefreshFacts['lastFailureReason'],
  }
  out.status = statusOf(facts)
  if (!facts.on) return out

  if (facts.lastSuccessAt) {
    out.list = {
      current: listPricesAreCurrent(facts),
      as_of: facts.lastSuccessAt,
      prices: storedListPrices(row!.listPrices)
        .filter((p) => p.scope === card.scope && card.handSetModels.has(p.model))
        .map(({ model, unit, cost }) => ({ model, unit, cost })),
    }
  }
  const held = await tx
    .select()
    .from(rateRefreshHeld)
    .where(and(eq(rateRefreshHeld.scopeKey, card.scope), isNull(rateRefreshHeld.dismissedAt)))
    .orderBy(asc(rateRefreshHeld.model), asc(rateRefreshHeld.unit))
  out.held = held.map((h) => ({
    id: h.id,
    model: h.model,
    unit: h.unit,
    old_cost_usd: h.oldCostUsd,
    proposed_cost_usd: h.proposedCostUsd,
    reason: h.reason as RateCardRefresh['held'][number]['reason'],
  }))
  return out
}
