import type { PerDeveloperSeries } from './per-developer'
import type { TierExposure } from './tier-exposure'
import type { RegionWidth } from './types'

export interface BehaviourReport {
  window: { from: string; to: string }
  width: RegionWidth
  region: { id: string; code: string; displayName: string } | null
  exposure: TierExposure
  perDeveloper: PerDeveloperSeries
}
