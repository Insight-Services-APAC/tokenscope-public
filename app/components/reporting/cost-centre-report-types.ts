import type {
  CostCentreScope,
  DriverRow,
  Forecast,
  OverSoftCap,
  ReportMeta,
  ChargeDailyPoint,
  DailyMetric,
  UsageBudgetCoverage,
  PeoplePageMeta,
} from '#shared/reports/types'
import type { SplitAxis } from '#shared/reports/split-axes'
import type { TierExposure } from '#shared/reports/tier-exposure'
import type { UnitPeopleUsage } from '#shared/reports/unit-people'
import type { ScopePerPerson } from './scope-hero-types'

export interface CostCentreCard {
  id: string
  code: string
  displayName: string
  regionCode: string
  burnUsd: number
  chargeUsd: number
  allocationUsd: number
  utilisation: number | null
  exhaustionDate: string | null
  forecast: Forecast | null
  asOfDate: string | null
  peopleUsage?: UnitPeopleUsage
  m365?: { indicativeUsd: number; credits: number; dollarsIncomplete?: string }
  burnIncomplete?: string
}

export interface CostCentreReport {
  meta: ReportMeta
  cards: CostCentreCard[]
  scope?: CostCentreScope
  laneNote: string
  copilotChargebackPartialMonth?: boolean
}

export interface CostCentreDrill {
  meta: ReportMeta
  cc: { id: string; code: string; displayName: string; regionCode: string }
  burnUsd: number
  chargeUsd: number
  copilotChargebackPartialMonth: boolean
  vendor: { claudeUsd: number; copilotUsd: number; otherUsd: number }
  allocationUsd: number
  overSoftCap: OverSoftCap
  axis: string
  headlineUsd: number
  denominatorLabel: string
  rows: DriverRow[]
  budgets: CostCentreDriverList
  people: CostCentreDriverList
  splits?: Record<SplitAxis, CostCentreDriverList>
  exposure: TierExposure
  kpis: {
    genuineUsd: number
    chargeableUsd: number
    activeUsers: number
    momDeltaPct: number | null
    chargeMomDeltaPct: number | null
  }
  copilot: { pending: boolean; partialMonthUnavailable?: boolean }
  forecast: Forecast | null
  dailyMetrics?: DailyMetric[]
  chargeDaily?: ChargeDailyPoint[]
  budgetCoverage: UsageBudgetCoverage
  perPerson?: ScopePerPerson
  peopleUsage?: UnitPeopleUsage
}

export interface CostCentreDriverList {
  rows: DriverRow[]
  headlineUsd: number
  denominatorLabel: string
  people?: PeoplePageMeta
  axisNote?: string
}
