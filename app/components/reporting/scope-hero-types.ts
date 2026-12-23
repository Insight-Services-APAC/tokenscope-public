import type { ChargeGap } from '#shared/usage/charge-gap'
import type { ChargeDailyPoint, DailyMetric, Forecast, UsageBudgetCoverage } from '#shared/reports/types'

export interface ScopePerPerson {
  medianUsd: number
  top1: number
  top5: number
  top10: number
  emittingPeople: number
  peopleMomDelta: number | null
  medianMomDeltaPct: number | null
}

export interface ScopeHeroReport {
  meta: {
    month: string
    range?: { from: string; to: string } | null
    settledThrough?: string
  }
  kpis: {
    genuineUsd: number
    chargeableUsd: number | null
    openaiChargeableUsd?: number | null
    chargeIncomplete?: ChargeGap
    activeUsers: number
    momDeltaPct: number | null
    chargeMomDeltaPct: number | null
  }
  copilot: { pending: boolean; noChargeableOrg?: string | null; partialMonthUnavailable?: boolean; chargeableUsd?: number | null }
  forecast: Forecast | null
  dailyMetrics?: DailyMetric[]
  chargeDaily?: ChargeDailyPoint[]
  budgetCoverage: UsageBudgetCoverage
  perPerson?: ScopePerPerson
}
