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
  ReportMeta,
  SpendClass,
  ChargebackProviderSplit,
  ChargeDailyPoint,
  ChargeLanePoint,
  ChargebackLaneRow,
  RegionWidth,
  UsageSurfaceWeeklyCell,
  UsageBudgetCoverage,
  PeoplePageMeta,
} from '#shared/reports/types'
import type { ConcentrationStats } from '#shared/reports/concentration'

export interface RegionalReport {
  meta: ReportMeta
  width: 'region'
  region: { id: string; code: string; displayName: string } | null
  regionOptions: RegionOption[]
  allRegionsAvailable: boolean
  drill: { ouId: string; code: string; displayName: string } | null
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
    billedTeammates: number
    billedTokens: number
    avgChargePerBilledUser: number
  }
  copilot: {
    mode: 'pool-utilisation' | 'chargeback'
    pending: boolean
    noChargeableOrg?: string | null
    chargeableUsd: number | null
    partialMonthUnavailable?: boolean
  }
  forecast: Forecast | null
  actualUsd: number
  chargebackProviderSplit: ChargebackProviderSplit
  dailyMetrics: DailyMetric[]
  budgetCoverage: UsageBudgetCoverage
  chargeDaily: ChargeDailyPoint[]
  perPerson?: ScopePerPerson
  chargebackLanes: ChargebackLaneRow[]
  practices: {
    key: string
    label: string
    value: number
    spendClass: SpendClass
    isDefault: boolean
  }[]
  chargebackByCostCentre: { key: string; label: string; value: number | null; chargeIncomplete?: ChargeGap }[]
  vendorSplit: { claudeUsd: number; copilotUsd: number; codexUsd: number; otherUsd: number } | null
  exceptions: {
    teammateId: string
    name: string
    currentWeekUsd: number
    baselineMeanUsd: number
    deltaPct: number
    isActive: boolean
    isProvisional: boolean
  }[]
  velocityThreshold: number
}

export interface RegionalDriversResp {
  axis: string
  lane?: SpendLens
  width: RegionWidth
  region: { id: string; code: string; displayName: string } | null
  headlineUsd: number
  rows: DriverRow[]
  measureLanes?: MeasureLanes
  billedLane?: BilledLaneMeta
  chargebackCoverage?: ChargebackCoverage
  unallocatedUsd?: number
  axisNote?: string
  people?: PeoplePageMeta
  concentration?: ConcentrationStats
}

export interface RegionalTrendResp {
  width: RegionWidth
  region: { id: string; code: string; displayName: string } | null
  window: { from: string; to: string }
  windowDays: number
  series: { day: string; key: 'claude-code' | 'copilot-cli' | 'copilot-agent' | 'm365-copilot' | 'codex' | 'other'; value: number }[]
  chargeSeries: ChargeDailyPoint[]
  chargeLanes: ChargeLanePoint[]
  usageWeeklyLanes: UsageSurfaceWeeklyCell[]
}
