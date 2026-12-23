import type { DollarLever, KpiTone, LicenceLever, PracticeLever, ProjectLeverColumn, UsdRange } from './levers'

export interface FinopsClock {
  today: string
  settledThrough: string
  leverDay: string | null
  windowStart: string | null
}

export interface FinopsScope {
  regionId: string | null
  regions: { id: string; name: string }[]
}

export interface FinopsKpis {
  cacheHitRate: { value: number | null; tone: KpiTone | null }
  modelFit: { value: number | null; tone: KpiTone | null }
  anomalyShare: { value: number | null; tone: KpiTone | null }
  costPerDevDay: { mean: number | null; p50: number | null; p90: number | null }
}

export interface PracticeLeverRow {
  lever: PracticeLever
  name: string
  range: UsdRange | null
  people: number
  basis: string | null
  notPriced: string | null
}

export type LicenceUnavailable = 'off' | 'not-connected' | 'not-read'

export interface LicenceLeverRow {
  lever: LicenceLever
  name: string
  range: UsdRange | null
  idleSeats: number | null
  unavailable: LicenceUnavailable | null
}

export interface UnitRow {
  unitId: string | null
  name: string
  kind: 'unit' | 'unplaced'
  people: number
  range: UsdRange
  topLever: string | null
}

export interface ProjectRow {
  projectId: string
  code: string
  name: string
  unitName: string | null
  members: number
  spendUsd: number
  range: UsdRange
}

export interface PersonRow {
  teammateId: string
  name: string
  unitName: string | null
  mainLever: DollarLever | null
  range: UsdRange
  trialStarted: boolean
}

export interface HistoryPoint {
  day: string
  low: number
  high: number
}

export interface MeasuredSavings {
  campaigns: number
  largest: { campaignId: string; name: string; day: number; usdPerMonth: number }
}

export interface ProjectCampaign {
  id: string
  name: string
  startDay: string
  dayIndex: number | null
  audience: string
}

export interface OpportunitiesBody {
  clock: FinopsClock
  scope: FinopsScope
  spendUsd: number
  peopleCount: number
  peoplePending: number
  headline: UsdRange
  history: HistoryPoint[]
  measured: MeasuredSavings | null
  kpis: FinopsKpis
  practiceLevers: PracticeLeverRow[]
  licenceLevers: LicenceLeverRow[]
  units: UnitRow[]
  projects: ProjectRow[]
  people: PersonRow[]
}

export interface ProjectMemberRow {
  teammateId: string
  name: string
  spendUsd: number
  levers: Record<ProjectLeverColumn, UsdRange>
}

export interface ProjectOpportunitiesBody {
  clock: FinopsClock
  project: { id: string; code: string; name: string; unitName: string | null; members: number; spendUsd: number }
  peoplePending: number
  combined: UsdRange
  totals: Record<ProjectLeverColumn, UsdRange>
  members: ProjectMemberRow[]
  campaigns: ProjectCampaign[]
}

export interface FrontierPricing {
  pricedUsd: number
  unpricedUsd: number
  noLineModels: string[]
  noWorkhorseModels: string[]
}

const OF_A_PERSON: Record<string, string> = { you: 'they', your: 'their', yours: 'theirs', yourself: 'themselves' }

// why(invariant): the insights speak to the person themselves; a FinOps reader looks at somebody else's page, so the same sentence is told about them there.
export function aboutThePerson(text: string): string {
  return text.replace(/\b(yourself|yours|your|you)\b/gi, (w) => {
    const other = OF_A_PERSON[w.toLowerCase()]!
    return w[0] === 'Y' ? other[0]!.toUpperCase() + other.slice(1) : other
  })
}

export interface PersonFinding {
  id: string
  headline: string
  levers: string[]
  range: UsdRange | null
  pricing?: FrontierPricing
}

export interface PersonOpportunitiesBody {
  clock: FinopsClock
  person: { teammateId: string; name: string; unitName: string | null }
  workedOut: boolean
  spendUsd: number
  combined: UsdRange
  levers: { lever: DollarLever; name: string; range: UsdRange }[]
  practiceLevers: PracticeLever[]
  findings: PersonFinding[]
}
