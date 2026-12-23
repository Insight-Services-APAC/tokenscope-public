import type { ChargeGap } from '#shared/usage/charge-gap'
import type { SpendLens } from '#shared/usage/lens'
import type { RegionOption } from '../ui/RegionSelector.vue'
import type { ScopePerPerson } from './scope-hero-types'
import type {
  BilledLaneMeta,
  ChargebackCoverage,
  MeasureLanes,
  DailyMetric,
  DriverRow,
  Forecast,
  ProviderSplit,
  ChargebackProviderSplit,
  ChargeDailyPoint,
  ChargebackLaneRow,
  ReportMeta,
  UsageBudgetCoverage,
  PeoplePageMeta,
} from '#shared/reports/types'

export interface AcrossRegionCard {
  regionId: string | null
  code: string | null
  displayName: string
  genuineUsd: number
  anthropicChargeableUsd: number
  copilotChargeableUsd: number
  openaiChargeableUsd?: number | null
  chargeableUsd: number | null
  chargeIncomplete?: ChargeGap
  activeUsers: number
  avgPerUserUsd: number
  sharePct: number
}

export interface AcrossChargebackRegion {
  regionId: string | null
  label: string
  chargeableUsd: number | null
  chargeIncomplete?: ChargeGap
}

export type AcrossPerPerson = ScopePerPerson

export interface AcrossReport {
  meta: ReportMeta
  width: 'all-regions'
  region: null
  regionOptions: RegionOption[]
  allRegionsAvailable: boolean
  kpis: {
    genuineUsd: number
    chargeableUsd: number | null
    openaiChargeableUsd?: number | null
    chargeIncomplete?: ChargeGap
    anthropicChargeableUsd: number
    tokens: number
    activeUsers: number
    momDeltaPct: number | null
    chargeMomDeltaPct: number | null
    avgPerUserUsd: number
    billedTeammates: number
    billedTokens: number
    avgChargePerBilledUser: number
  }
  copilot: {
    mode: 'pool-utilisation' | 'chargeback'
    pending: boolean
    chargeableUsd: number | null
    partialMonthUnavailable?: boolean
  }
  forecast: Forecast | null
  actualUsd: number
  providerSplit: ProviderSplit
  chargebackProviderSplit: ChargebackProviderSplit
  dailyMetrics: DailyMetric[]
  budgetCoverage: UsageBudgetCoverage
  chargeDaily: ChargeDailyPoint[]
  chargebackLanes: ChargebackLaneRow[]
  perPerson?: AcrossPerPerson
  regionCards: AcrossRegionCard[]
  chargebackByRegion: AcrossChargebackRegion[]
}

export type ConcentrationSegmentKey = 'power' | 'heavy' | 'typical' | 'light'

export interface ConcentrationSegmentStat {
  key: ConcentrationSegmentKey
  label: string
  count: number
  totalUsd: number
  sharePct: number
  avgUsd: number
  medianUsd: number
}

export interface ConcentrationCohortStat {
  key: 'top1' | 'next9' | 'next40' | 'bottom50'
  label: string
  count: number
  totalUsd: number
  sharePct: number
}

export interface ConcentrationStats {
  activeUsers: number
  totalUsd: number
  top1: number
  top5: number
  top10: number
  segments: ConcentrationSegmentStat[]
  cohorts?: ConcentrationCohortStat[]
}

export interface AcrossDriversResp {
  axis: string
  lane?: SpendLens
  headlineUsd: number
  rows: DriverRow[]
  concentration: ConcentrationStats
  measureLanes?: MeasureLanes
  billedLane?: BilledLaneMeta
  chargebackCoverage?: ChargebackCoverage
  unallocatedUsd?: number
  axisNote?: string
  people?: PeoplePageMeta
}
