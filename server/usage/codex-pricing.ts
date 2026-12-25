import { sql } from 'drizzle-orm'
import type { CodexPricing } from '../../shared/usage/openai-surface'
import { toolsCountingUnpricedTokens } from '../../shared/usage/provider-capabilities'
import { PROVIDER_ARCHIVE_FLOOR_SQL } from './provider-retention'
import { UNPRICED_TOKENS_FLOOR_KEY, UNPRICED_TOKENS_HANDOFF_KEY } from './unpriced-tokens-handoff'

export const codexMissingRate = sql`ar.metadata->>'cost_availability' = 'rate-unavailable'`
export const codexNativeUsd = sql`ar.metadata->>'codex_cost_source' = 'native-usd'`
export const codexEstimatedUsd = sql`ar.metadata->>'codex_cost_source' = 'estimated-usd'`
export const codexCreditEstimate = sql`(sum((ar.metadata->>'openai_credit_micros')::numeric) / 1000000)::text`

export function codexPricing(
  estimated: boolean,
  missing: boolean,
  nativeUsd = false,
  estimatedUsd = false,
): CodexPricing | undefined {
  if (nativeUsd || estimatedUsd) {
    if (missing) return 'partial-reported'
    if (estimated || (nativeUsd && estimatedUsd)) return 'mixed'
    return nativeUsd ? 'native-usd' : 'estimated-usd'
  }
  if (missing) return estimated ? 'partial-estimate' : 'rate-unavailable'
  if (estimated) return 'estimated'
}

// why(invariant): a rollup row's unpriced tokens are its own count (0258), so a day priced at $0 reads $0.00. A row the 0258 rebuild has not rewritten (rebuild not done, or a day below the archive floor of that time) still counts whole on tokens and no dollars, as does a tool that keeps no count.
export function rollupUnpricedTokens(alias: string) {
  const a = sql.raw(alias)
  const counting = sql.raw(toolsCountingUnpricedTokens().map((t) => `'${t}'`).join(', '))
  const notRebuilt = sql`(${a}.tool NOT IN (${counting}) OR ${a}.day < COALESCE((SELECT value::date FROM kv_store WHERE mount = 'usage-rollup' AND key = ${sql.raw(`'${UNPRICED_TOKENS_FLOOR_KEY}'`)}), ${PROVIDER_ARCHIVE_FLOOR_SQL})
    OR (SELECT value FROM kv_store WHERE mount = 'usage-rollup' AND key = ${sql.raw(`'${UNPRICED_TOKENS_HANDOFF_KEY}'`)}) IS DISTINCT FROM 'done')`
  return sql`(CASE WHEN ${a}.cost_usd = 0 AND ${a}.tokens > 0 AND ${notRebuilt} THEN ${a}.tokens ELSE LEAST(${a}.unpriced_tokens, ${a}.tokens) END)`
}
