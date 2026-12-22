import { buildTierExposure as build } from '../../../../server/reporting/engine/tier-exposure'
import { bandForModel } from '../../../../shared/reports/tier-exposure'
import { exposureSourcesOf } from '../../../../shared/usage/provider-capabilities'
import { resolveTier, type CatalogEntry } from '../../../../server/usage/insights'
import type { TierExposureRow } from '../../../../server/usage/spend/types'

export interface Fixture {
  provider: string
  model: string | null
  context_window: string | null
  day: string
  spend: string
  tokens: string
  token_rows: number
  interactions: string
  interaction_rows: number
  unpriced?: boolean
}

function asRow(f: Fixture, catalog: CatalogEntry[]): TierExposureRow {
  const usd = Number(f.spend)
  return {
    key: JSON.stringify(f), label: f.model ?? 'No model', dims: { day: f.day, model: f.model },
    usd, tokens: f.unpriced ? 0 : Number(f.tokens), interactions: Number(f.interactions), measured: f.model !== null && !f.unpriced,
    unpricedTokens: f.unpriced ? Number(f.tokens) : 0,
    unpricedRecords: 0,
    gaps: f.model === null && usd !== 0 ? [{ reason: f.provider === 'github' ? 'provider-day-grain' : 'unmodelled-provider-cost', usd }] : [],
    sources: exposureSourcesOf(f.provider), provider: f.provider,
    tier: f.model ? bandForModel(f.model, resolveTier(f.model, catalog)) : 'no-model',
    contextWindow: f.context_window, tokensMeasured: f.token_rows > 0, interactionsMeasured: f.interaction_rows > 0,
  }
}

export function buildTierExposure(rows: Fixture[], catalog: CatalogEntry[], everWritten: ReadonlySet<string>, window: { from: string; to: string }) {
  return build(rows.map((r) => asRow(r, catalog)), everWritten, window)
}

