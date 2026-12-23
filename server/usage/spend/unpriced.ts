import { sql, type SQL } from 'drizzle-orm'
import { creditPricedToolsSql, rateCardToolsSql } from '../../../shared/usage/provider-capabilities'
import { rollupUnpricedTokens } from '../codex-pricing'
import { m365UnpricedCreditsSql } from '../m365-lane'

// why(invariant): the one rule for "this usage has no price", above zero when the row holds any. The provider table says which tools a rate card prices and which a credit price does; a row of any other tool with no dollars is a real zero.
// why(perf): the credit price is looked up only on a row that carries such credits, inside the read that already holds the row.
function unpriced(alias: string, day: SQL, rateCard: SQL): SQL {
  const a = sql.raw(alias)
  return sql`(CASE WHEN ${a}.tool IN (${rateCardToolsSql()}) THEN ${rateCard}
                   WHEN ${a}.tool IN (${creditPricedToolsSql()}) THEN COALESCE(${m365UnpricedCreditsSql(day, sql`${a}.credits`)}, 0)
                   ELSE 0 END)`
}

// why(invariant): the two forms agree, so a figure reads the same from the rollup and from the live view.
export function rollupUnpriced(alias: string): SQL {
  const a = sql.raw(alias)
  return unpriced(alias, sql`${a}.day`, sql`${rollupUnpricedTokens(alias)} + ${a}.unpriced_records`)
}

export function liveUnpriced(alias: string): SQL {
  const a = sql.raw(alias)
  return unpriced(alias, sql`(${a}.ts_event AT TIME ZONE 'UTC')::date`, sql`COALESCE(${a}.unpriced_tokens, 0) + COALESCE(${a}.unpriced_records, 0)`)
}
