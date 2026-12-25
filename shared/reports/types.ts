import type { ChargeGap } from '../usage/charge-gap'
import type { UsageProvenance } from '../usage/provenance'
import type { ArmMeasure, BilledMeasure } from './provider-measure'

export type { ArmMeasure, BilledMeasure }

export const ALL_REGIONS = 'all'

export type RegionWidth = 'all-regions' | 'region'

export const REPORT_SCOPES = ['ai-budget', 'region', 'cost-centre', 'finance'] as const
export type ReportScope = (typeof REPORT_SCOPES)[number]

export function isReportScope(v: string): v is ReportScope {
  return (REPORT_SCOPES as readonly string[]).includes(v)
}

export const LEGACY_REPORT_SCOPES = {
  across: { scope: 'region', region: ALL_REGIONS },
  'across-regions': { scope: 'region', region: ALL_REGIONS },
  regional: { scope: 'region', region: null },
} as const satisfies Record<string, { scope: ReportScope; region: string | null }>

export type LegacyReportScope = keyof typeof LEGACY_REPORT_SCOPES

export function isLegacyReportScope(v: string): v is LegacyReportScope {
  return Object.prototype.hasOwnProperty.call(LEGACY_REPORT_SCOPES, v)
}

//
//
export type SpendClass = 'estimated' | 'indicative' | 'pooled-usage' | 'billed'

export type MeasureLane = 'attributed' | 'billed'

export type MeasureLanes = Record<string, MeasureLane>

export type BilledLaneAvailability =
  | 'present'
  | 'no-data-yet'
  | 'none-in-scope'

export interface BilledAxisArm {
  id: string
  provider: string
  measure: ArmMeasure
  source: 'provider_usage_fact' | 'v_finance_copilot_pool_chargeback'
  availability: BilledLaneAvailability
  totalUsd: number
  rows: DriverRow[]
}

export interface ChargebackGap {
  provider: string | null
  reason: string
}

export interface ChargebackCoverage {
  providers: string[]
  gaps: ChargebackGap[]
}

export function chargebackScopeClause(coverage: ChargebackCoverage | undefined): string | null {
  if (!coverage || coverage.gaps.length === 0) return null
  if (coverage.providers.length === 0) return null
  return `${coverage.providers.map(vendorLabel).join(' + ')} only`
}

export interface BilledLaneMeta {
  availability: BilledLaneAvailability
  billedUsd: number | null
  consumptionUsd: number
  arms: BilledAxisArm[]
  detailFrom?: string
  detailNote?: string | null
  detailRetired?: boolean
}

export type DriverIndicativeReason =
  | 'usage-not-yet-billed'
  | 'no-attributable-usage'

export interface DriverSurfaceAmount {
  lane: string
  label: string
  usd: number
}

export interface DriverProvenanceAmount {
  provenance: UsageProvenance
  usd: number
}

export const MODEL_TIER_BANDS = [
  'frontier',
  'workhorse',
  'lightweight',
  'specialised',
  'unclassified',
] as const
export type ModelTierBand = (typeof MODEL_TIER_BANDS)[number]

export const MODEL_TIER_LABELS: Readonly<Record<ModelTierBand, string>> = {
  frontier: 'Frontier',
  workhorse: 'Mid',
  lightweight: 'Economy',
  specialised: 'Specialised',
  unclassified: 'Unclassified',
}

export interface DriverTierAmount {
  band: ModelTierBand
  label: string
  usd: number
}

export interface PeoplePageMeta {
  total: number
  totalUsd: number
  matched: number
  restUsd: number | null
  nextCursor: string | null
  checksum?: string
}

export interface DriverRow {
  key: string
  label: string
  note?: string
  usd: number
  sharePct: number
  spendClass: SpendClass
  indicativeReason?: DriverIndicativeReason
  gap_reason?: string | null
  dims?: Record<string, string | null>
  surfaceBreakdown?: DriverSurfaceAmount[]
  provenanceBreakdown?: DriverProvenanceAmount[]
  budgetUsd?: number | null
  tierBreakdown?: DriverTierAmount[]
  scopeShareUsd?: number
  scopeShareLabel?: string
  assignedUsd?: number
  assignedPeople?: number
  assignedOtherUnitPeople?: number
  // why(invariant): the screen's own words for an amount that is unknown or a lower bound; usd is then only its known part.
  usdText?: string
}

export type ProviderVendor = 'anthropic' | 'github' | 'usage'

export type SettlingState = 'estimated' | 'settling' | 'settled'

export interface ProviderState {
  vendor: ProviderVendor
  state: SettlingState
  settlesAt?: string
  asOfDate?: string
  invoiceReconciled?: boolean
  closeRun: false
}

export interface ReportCoverageMeta {
  applicable: boolean
  denominator: number | null
  connected: number
  nonConnected: number
  stale: boolean
  // why(invariant): the read itself failed, so nothing may be claimed complete from these zeros.
  readFailed?: true
}

export interface CopilotPoolProjection {
  seatFinalUsd: number
  creditsMtdUsd: number
  projectedCreditsUsd: number
  poolUsd: number
  projectedOverageUsd: number
  spendClass: 'estimated'
}

export interface Forecast {
  asOfDate: string | null
  daysElapsed: number
  dayOfMonth: number
  daysInMonth: number
  factor: number
  meteredMtdUsd: number
  meteredProjectedUsd: number
  copilot?: CopilotPoolProjection
  projectedUsd: number
}

export interface ProviderSplitEntry {
  spendUsd: number
  activeUsers: number
}

export interface ProviderSplit {
  codex?: ProviderSplitEntry
  claudeCode: ProviderSplitEntry
  copilotCli: ProviderSplitEntry
  copilotAgent: ProviderSplitEntry
  microsoft?: ProviderSplitEntry & { dollarsIncomplete?: string }
  other: ProviderSplitEntry
}

export interface ChargebackProviderSplit {
  anthropicUsd: number
  // why(invariant): present only while OpenAI is charged; null is a charge it gave no price for.
  openaiUsd?: number | null
  chargeIncomplete?: ChargeGap
  copilotUsd: number | null
  partialMonthUnavailable?: boolean
}

// why(invariant): in every charge point below, null is an amount the provider gave no price for, and chargeIncomplete says the amount is only the priced part.
export interface ChargeDailyPoint {
  day: string
  chargeUsd: number | null
  chargeIncomplete?: ChargeGap
}

export interface ChargeLanePoint {
  day: string
  lane: string
  chargeUsd: number | null
  chargeIncomplete?: ChargeGap
}

export interface UsageSurfaceWeeklyCell {
  weekStart: string
  lane: string
  usd: number
}

export interface ChargebackLaneRow {
  lane: string
  chargeUsd: number | null
  chargeIncomplete?: ChargeGap
}

export interface ChargeDowBucket {
  dow: number
  chargeUsd: number | null
  chargeIncomplete?: ChargeGap
}

export interface AcrossTrendPoint {
  day: string
  key: 'claude-code' | 'copilot-cli' | 'copilot-agent' | 'm365-copilot' | 'codex' | 'other'
  value: number
}

export interface AcrossTrend {
  window: { from: string; to: string }
  series: AcrossTrendPoint[]
  chargeSeries: ChargeDailyPoint[]
  chargeLanes: ChargeLanePoint[]
  usageWeeklyLanes: UsageSurfaceWeeklyCell[]
}

export interface SeasonalityCell {
  dow: number
  weekIdx: number
  value: number
}

export interface Seasonality {
  window: { from: string; to: string }
  weeks: string[]
  cells: SeasonalityCell[]
  chargeDow: ChargeDowBucket[]
}

export interface ActiveTrendPoint {
  day: string
  codex?: number
  claudeCode: number
  copilot: number
}

export interface ActiveTrend {
  window: { from: string; to: string }
  series: ActiveTrendPoint[]
}

export interface CostCentreSummary {
  totalBurnUsd: number
  totalAllocationUsd: number
  // why(invariant): present when a unit's usage leaves some out for want of a price.
  burnLowerBound?: true
  countOverBudget: number
  countNearBudget: number
  countOnTrack: number
  countNotStarted: number
  countNoAllocation: number
  asOfDate: string | null
}

export interface CostCentreScopeOption {
  id: string
  displayName: string
  regionCode: string
  regionName?: string
  owned: boolean
}

export interface CostCentreScope {
  options: CostCentreScopeOption[]
  defaultCcId: string | null
  scopeLabel: string | null
}

export const CC_NEAR_BUDGET_THRESHOLD = 0.8

export type CostCentreBudgetState = 'over' | 'warn' | 'ok' | 'not-started' | 'none'

export function costCentreBudgetState(utilisation: number | null): CostCentreBudgetState {
  if (utilisation == null) return 'none'
  if (utilisation >= 1) return 'over'
  if (utilisation >= CC_NEAR_BUDGET_THRESHOLD) return 'warn'
  if (!(utilisation > 0)) return 'not-started'
  return 'ok'
}

export interface DailyMetric {
  day: string
  genuineUsd: number
  tokens: number
  activeUsers: number
}

export interface UsageBudgetCoverage {
  scopeLabel: string | null
  totalUsd: number
  budgetedUsd: number
  taggedNoBudgetUsd: number
  untaggedUsd: number
  untaggableUsd: number
  // why(invariant): on Business Unit scope untagged usage counts in no unit until tagged, so untaggedUsd is 0 by rule, not by fact.
  untaggedOutsideScope?: true
}

export const OVER_SOFT_CAP_GROUPS = ['on-projects', 'on-no-project'] as const
export type OverSoftCapGroup = (typeof OVER_SOFT_CAP_GROUPS)[number]

export interface OverSoftCapRow {
  teammateId: string
  teammate: string
  isActive: boolean
  isProvisional: boolean
  unallocatedUsd: number
  capMultiple: number | null
  taggedRate: number
  projects: number
  group: OverSoftCapGroup
}

export interface OverSoftCap {
  softCapUsd: number
  rosterCount: number
  rosterUsd: number
  allocatedUsd: number
  unallocatedUsd: number
  over: OverSoftCapRow[]
  overCount: number
  overUsd: number
  maxUnallocatedUsd: number
  groups: Record<OverSoftCapGroup, PeoplePageMeta>
  withinAllowance: {
    teammates: number
    unallocatedUsd: number
    fullyAllocated: number
  }
}

export interface UsageFreshness {
  countedThrough: string | null
  now: string
  late: boolean
}

export interface ReportMeta {
  month: string
  monthFloor: string
  asOfDate: string | null
  settledThrough?: string
  providerStates: ProviderState[]
  coverage?: ReportCoverageMeta
  usageFreshness?: UsageFreshness
  scope: ReportScope
  range?: { from: string; to: string }
}

export function vendorLabel(vendor: string | null | undefined): string {
  const v = (vendor ?? '').toLowerCase()
  if (v.includes('anthropic') || v === 'claude') return 'Anthropic'
  if (v === 'openai' || v === 'codex') return 'OpenAI Codex'
  if (v.includes('github') || v.includes('copilot')) return 'GitHub Copilot'
  return vendor ? vendor.charAt(0).toUpperCase() + vendor.slice(1) : 'Provider'
}
