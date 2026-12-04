export type FinanceTrustSource = 'anthropic' | 'github' | 'm365-credits' | 'm365-seats'

export interface FinanceTrustAction {
  label: string
  href: string
}

export interface FinanceTrustRow {
  source: FinanceTrustSource
  label: string
  preview: boolean
  countedUpTo: string
  delayNote: string | null
  explained: string
  missing: string | null
  action: FinanceTrustAction | null
}

export interface FinanceTrustGivingBack {
  text: string
  systemAccess: FinanceTrustAction | null
  adminNote: string | null
}

export interface FinanceTrust {
  headline: string
  explainedPct: number | null
  nothingMissing: boolean
  rows: FinanceTrustRow[]
  givingBack: FinanceTrustGivingBack
}
