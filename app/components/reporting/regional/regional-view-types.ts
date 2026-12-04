import type { ProviderSplit } from '#shared/reports/types'
import type { RegionalReport as BaseRegionalReport } from '../regional-report-types'

export interface RegionalReport extends BaseRegionalReport {
  providerSplit: ProviderSplit
}

export type { RegionalDriversResp, RegionalTrendResp } from '../regional-report-types'
