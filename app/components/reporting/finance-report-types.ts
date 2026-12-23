import type { ChargeGap } from '#shared/usage/charge-gap'
import type { DriverRow, PeoplePageMeta, ReportMeta } from '#shared/reports/types'
import type { FinanceOpenAiPanel } from '#shared/reports/finance-openai'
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
  copilotLanes: FinancePricedLane[]
  anthropicLanes: FinancePricedLane[]
  providers: FinanceBillProvider[]
  microsoft?: FinanceMicrosoftRow
  openai?: FinanceOpenAiBill
}

// why(invariant): null is an amount OpenAI gave no price for, and one that is not complete is only the priced part. Every nullable amount below reads the same way.
export interface FinanceOpenAiBill {
  readUsd: number | null
  readComplete: boolean
  chargedUsd: number | null
  chargedComplete: boolean
  // why(provider): the days of the window OpenAI's bill was not read in full for; absent when every day was.
  unreadDays?: string[]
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
  usd: number | null
}

export interface FinancePricedLane extends FinanceCouLane {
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
  chargeableUsd: number | null
  lanes: FinanceCouLane[]
  openaiUsd?: number | null
  openaiComplete?: boolean
  openaiMayFall?: true
}

export interface FinanceExemptGap {
  indicativeUsageUsd: number
  chargebackUsd: number | null
  gapUsd: number | null
  chargeIncomplete?: ChargeGap
  copilotChargebackUsd: number
}

export interface FinanceLaneChange {
  lane: string
  label: string
  thenUsd: number | null
  nowUsd: number | null
  diffUsd: number | null
}

export interface FinanceUnitChange {
  couId: string | null
  code: string | null
  displayName: string
  regionCode: string | null
  thenUsd: number | null
  nowUsd: number | null
  diffUsd: number | null
  chargeIncomplete?: ChargeGap
  lanes: FinanceLaneChange[]
}

export interface FinanceChangedSinceRecorded {
  recordedAt: string
  lastLandedAt: string | null
  units: FinanceUnitChange[]
  totalDiffUsd: number | null
}

export interface FinanceReport {
  meta: ReportMeta
  billCheck: FinanceBillCheck
  openai?: FinanceOpenAiPanel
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
  lanes: FinancePricedLane[]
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
  openai?: { chargeUsd: number | null; complete: boolean }
  chargeableUsd: number | null
  chargeIncomplete?: ChargeGap
  projectOverlay: DriverRow[]
  projectHeadlineUsd: number
  overageDrivers: OverageDrivers | null
  homingNote: string
}

export interface FinancePagedPeople {
  anthropic: PagedPeopleOf<AnthropicCharge>
  overage: PagedPeople
}
