import type { DriverRow, PeoplePageMeta, ReportMeta } from '#shared/reports/types'
import type { PagedPeople, PagedPeopleOf } from '../../composables/usePagedPeople'

export type CopilotMode = 'pool-utilisation' | 'chargeback'

export interface FinanceBillProvider {
  provider: string
  billUsd: number
  unsettled: boolean
}

export interface FinanceBillCheck {
  chargebackUsd: number
  billUsd: number
  deltaUsd: number
  matched: boolean
  unsettled: boolean
  copilotChargebackUsd: number
  copilotLanes: FinanceCouLane[]
  anthropicLanes: FinanceCouLane[]
  providers: FinanceBillProvider[]
  microsoft?: FinanceMicrosoftRow
}

export interface FinanceMicrosoftRow {
  countedCredits: number
  countedUsd: number | null
  countedIncomplete: string | null
  fundingUsd: number | null
  fundingIncomplete: string[]
  gapUsd: number | null
  fundingCaughtUp: boolean | null
  chargedUsd: 0
}

export interface FinanceCouLane {
  lane: string
  label: string
  usd: number
}

export interface FinanceCouRow {
  couId: string | null
  code: string | null
  displayName: string
  regionCode: string | null
  anthropicUsd: number
  copilotUsd: number
  copilotPending: boolean
  chargeableUsd: number
  lanes: FinanceCouLane[]
}

export interface FinanceExemptGap {
  indicativeUsageUsd: number
  chargebackUsd: number
  gapUsd: number
  copilotChargebackUsd: number
}

export interface FinanceLaneChange {
  lane: string
  label: string
  thenUsd: number
  nowUsd: number
  diffUsd: number
}

export interface FinanceUnitChange {
  couId: string | null
  code: string | null
  displayName: string
  regionCode: string | null
  thenUsd: number
  nowUsd: number
  diffUsd: number
  lanes: FinanceLaneChange[]
}

export interface FinanceChangedSinceRecorded {
  recordedAt: string
  lastLandedAt: string | null
  units: FinanceUnitChange[]
  totalDiffUsd: number
}

export interface FinanceReport {
  meta: ReportMeta
  billCheck: FinanceBillCheck
  cous: FinanceCouRow[]
  copilot: {
    mode: CopilotMode
    pending: boolean
    unclassifiedWarning: boolean
  }
  exemptGap: FinanceExemptGap
  changedSinceRecorded?: FinanceChangedSinceRecorded | null
  region: string | null
  regionName: string | null
  homingNote: string
}

export interface AnthropicCharge {
  teammateId: string
  label: string
  chargeUsd: number
  lanes: FinanceCouLane[]
}

export interface CopilotPooledLine {
  orgId: string | null
  label: string
  licenseUsd: number
  overageUsd: number
  unclassifiedUsd: number
  netUsd: number
  unsettled: boolean
}

export interface CopilotPoolUtilisation {
  usageGrossUsd: number
  poolUsd: number
  utilisation: number | null
  unclassifiedNetUsd: number
}

export interface OverageDrivers {
  overageNetUsd: number
  perSeatShareUsd: number
  rows: DriverRow[]
  people?: PeoplePageMeta
}

export interface FinanceDrill {
  meta: ReportMeta
  cou: { id: string; code: string; displayName: string; regionCode: string | null }
  anthropicCharges: AnthropicCharge[]
  anthropicPeople?: PeoplePageMeta
  anthropicChargeableUsd: number
  copilot: {
    mode: CopilotMode
    pending: boolean
    pooledLines: CopilotPooledLine[] | null
    poolUtilisation: CopilotPoolUtilisation | null
    chargeableUsd: number | null
    licenseNetUsd: number
    overageNetUsd: number
    unclassifiedNetUsd: number
    unsettled: boolean
  }
  chargeableUsd: number
  projectOverlay: DriverRow[]
  projectHeadlineUsd: number
  overageDrivers: OverageDrivers | null
  homingNote: string
}

export interface FinancePagedPeople {
  anthropic: PagedPeopleOf<AnthropicCharge>
  overage: PagedPeople
}
