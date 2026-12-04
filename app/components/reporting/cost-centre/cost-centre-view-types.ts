import type { CostCentreSummary, ActiveTrend, UsageSurfaceWeeklyCell } from '#shared/reports/types'
import type { PerDeveloperSeries } from '#shared/reports/per-developer'
import type { CostCentreReport as BaseCostCentreReport } from '../cost-centre-report-types'

export interface CostCentreReport extends BaseCostCentreReport {
  summary: CostCentreSummary
}

export type {
  CostCentreCard,
  CostCentreDrill,
  CostCentreDriverList,
} from '../cost-centre-report-types'

export interface CostCentreTrend {
  window: { from: string; to: string }
  windowDays: number
  series: { day: string; key: 'claude-code' | 'copilot-cli' | 'copilot-agent' | 'm365-copilot' | 'other'; value: number }[]
  activeTrend: ActiveTrend
  usageWeeklyLanes: UsageSurfaceWeeklyCell[]
  perDeveloper: PerDeveloperSeries
}
