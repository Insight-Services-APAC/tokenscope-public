import { TIER_BAND_LABELS, type TierBand, type TierExposureArm } from '#shared/reports/tier-exposure'

export const TIER_BAND_TOKENS: Record<TierBand, string> = {
  frontier: '--brand-hunger',
  mid: '--brand-harmony',
  economy: '--brand-vision',
  specialised: '--brand-zeal',
  unclassified: '--carbon-3',
  'no-model': '--calm',
}

export const CONTEXT_BAND_TOKEN_CYCLE = [
  '--brand-harmony',
  '--brand-hunger',
  '--brand-vision',
  '--brand-zeal',
] as const

export function contextBandToken(index: number): string {
  return CONTEXT_BAND_TOKEN_CYCLE[index % CONTEXT_BAND_TOKEN_CYCLE.length]!
}

export const CONTEXT_REMAINDER_TOKEN = '--calm'

export interface ExposureSegment {
  band: TierBand
  label: string
  token: string
  sharePct: number
}

export interface ExposureLegendRow {
  band: TierBand
  label: string
  token: string
  spendUsd: number
  spendSharePct: number | null
  consumption: number | null
  consumptionSharePct: number | null
}

export interface ExposureBars {
  money: ExposureSegment[]
  volume: ExposureSegment[]
}

export interface ExposureView {
  bars: ExposureBars
  legend: ExposureLegendRow[]
  volumeCoverageNote: string | null
}

export function buildExposureView(arm: TierExposureArm): ExposureView {
  const seg = (band: TierBand, sharePct: number): ExposureSegment => ({
    band,
    label: TIER_BAND_LABELS[band],
    token: TIER_BAND_TOKENS[band],
    sharePct,
  })

  const money: ExposureSegment[] = []
  const volume: ExposureSegment[] = []
  const legend: ExposureLegendRow[] = []

  for (const b of arm.bands) {
    const present = b.spendUsd !== 0 || b.consumption !== null
    if (b.spendSharePct !== null && b.spendUsd !== 0) money.push(seg(b.band, b.spendSharePct))
    if (b.consumptionSharePct !== null) volume.push(seg(b.band, b.consumptionSharePct))
    if (present) {
      legend.push({
        band: b.band,
        label: TIER_BAND_LABELS[b.band],
        token: TIER_BAND_TOKENS[b.band],
        spendUsd: b.spendUsd,
        spendSharePct: b.spendSharePct,
        consumption: b.consumption,
        consumptionSharePct: b.consumptionSharePct,
      })
    }
  }

  const uncovered = arm.bandedSpendUsd - arm.consumptionCoveredSpendUsd
  const volumeCoverageNote =
    volume.length > 0 && uncovered > 0
      ? `Volume bar covers the ${arm.unit === 'tokens' ? 'token-counted' : 'activity-counted'} subset only.`
      : null

  return { bars: { money, volume }, legend, volumeCoverageNote }
}
