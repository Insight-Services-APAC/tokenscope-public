export interface MicrosoftSeatUnit {
  orgUnitId: string | null
  unitName: string | null
  seats: number
  idle: number | null
  idleMonthlyUsd: number | null
}

export interface MicrosoftCreditSplit {
  assigned: number
  tagged: number
  none: number
  total: number
}

export interface MicrosoftPageBody {
  connected: boolean
  month: string
  scope: { kind: 'company' | 'region'; name: string }
  canDownload: boolean
  headline: string
  seats: {
    total: number | null
    idle: number | null
    idleIsEstimate: boolean
    namesHidden: boolean
    seatPriced: boolean
    idleMonthlyUsd: number | null
    reportRefreshDate: string | null
    units: MicrosoftSeatUnit[]
  } | null
  credits: {
    credits: MicrosoftCreditSplit
    creditPriced: boolean
    usd: MicrosoftCreditSplit | null
  }
  limits: {
    asOf: string
    partial: boolean
    atOrOver: number
    onProjectWithBudgetLeft: number
    notCountedMixed: number
  } | null
  acrossTools: {
    seatHoldersUsingClaudeCode: number
    idleInCopilot: number | null
    idleMonthlyUsd: number | null
  } | null
}
