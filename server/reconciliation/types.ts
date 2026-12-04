
export type ReconcileProvider = 'anthropic' | 'github'

export type UnitType = 'tokens' | 'ai-credits'

export type SpendClass = 'billed' | 'estimated' | 'indicative'

export type IndicativeReason =
  | 'personal-subscription'
  | 'chargeback-exempt'
  | 'nfr-demo'
  | 'unknown-org'
  | 'copilot-pre-billing'

export type ReconcileCategory =
  | 'model_tokens'
  | 'copilot_interactive'
  | 'copilot_coding_agent'
  | 'web_search'
  | 'code_execution'
  | 'priority_tier'

export type ReconcileSubject =
  | { kind: 'teammate'; teammateId: string }
  | { kind: 'org'; costOwningUnitId: string | null }

export interface ReconciledLine {
  provider: ReconcileProvider
  enterpriseRef: string
  licenseOrg: string | null
  periodDate: string
  subject: ReconcileSubject
  category: ReconcileCategory
  unit: { quantity: number; unitType: UnitType }
  facets?: { gross: number; discount: number; net: number }
  rateUsdPerUnit: string
  amountUsd: string
  spendClass: SpendClass
  indicativeReason?: IndicativeReason
  raw: unknown
}

export interface AdapterPullOptions {
  startDate: string
  endDate: string
}

export interface Adapter {
  readonly provider: ReconcileProvider
  readonly enterpriseRef: string
  pull(opts: AdapterPullOptions): Promise<ReconciledLine[]>
}

export interface ReconcileResult {
  linesProcessed: number
  recordsWritten: number
  over: number
  under: number
  matched: number
  skippedUnresolved: number
  skippedInvalid: number
}
