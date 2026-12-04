import type { ContextUnbandedReason } from './context-window'

export const TIER_BANDS = [
  'frontier',
  'mid',
  'economy',
  'specialised',
  'unclassified',
  'no-model',
] as const
export type TierBand = (typeof TIER_BANDS)[number]

export const TIER_BAND_LABELS: Record<TierBand, string> = {
  frontier: 'Frontier',
  mid: 'Mid',
  economy: 'Economy',
  specialised: 'Specialised',
  unclassified: 'Unclassified',
  'no-model': 'No model on the record',
}

export type ModelCatalogTier = 'frontier' | 'workhorse' | 'lightweight' | 'specialised'

export function bandForModel(
  model: string | null | undefined,
  tier: ModelCatalogTier | null | undefined,
): TierBand {
  if (!model) return 'no-model'
  switch (tier) {
    case 'frontier':
      return 'frontier'
    case 'workhorse':
      return 'mid'
    case 'lightweight':
      return 'economy'
    case 'specialised':
      return 'specialised'
    default:
      return 'unclassified'
  }
}

export type ExposureUnit = 'tokens' | 'interactions'

export type ExposureKind = 'cost-and-tokens' | 'mix-only'

export type ExposureAvailability = 'ok' | 'no-data-yet'

export interface TierExposureBand {
  band: TierBand
  spendUsd: number
  consumption: number | null
  spendSharePct: number | null
  consumptionSharePct: number | null
}

export interface TierExposureCell {
  day: string
  band: TierBand
  spendUsd: number
  consumption: number | null
}

export interface TierExposureArm {
  provider: string
  kind: ExposureKind
  availability: ExposureAvailability
  unit: ExposureUnit
  bandedSpendUsd: number
  unbandedSpendUsd: number
  unbandedNote: string | null
  totalConsumption: number | null
  consumptionCoveredSpendUsd: number
  bands: TierExposureBand[]
  series: TierExposureCell[]
  contextWindow: ContextWindowExposure | null
}

export interface ContextWindowExposureBand {
  band: string
  spendUsd: number
  spendSharePct: number | null
  tokens: number | null
  tokensSharePct: number | null
}

export interface ContextWindowExposure {
  bands: ContextWindowExposureBand[]
  bandedSpendUsd: number
  unbandedSpendUsd: number
  unbandedReason: ContextUnbandedReason | null
}

export interface TierExposure {
  window: { from: string; to: string }
  bandOrder: TierBand[]
  providers: TierExposureArm[]
  detailFrom?: string
  detailNote?: string | null
  detailRetired?: boolean
}

export const BEHAVIOUR_ROLLING_DAYS = 60
