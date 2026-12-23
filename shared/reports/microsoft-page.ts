export type MicrosoftSeatRowKind = 'unit' | 'direct' | 'default' | 'none'

// why(invariant): a row is the sum of its unit and every unit under it, so the top rows add up to the total and the children of a row add up to that row; `direct` is the people held by the unit itself, listed beside its sub-units.
export interface MicrosoftSeatRow {
  key: string
  kind: MicrosoftSeatRowKind
  name: string
  seats: number
  active: number | null
  idle: number | null
  idleMonthlyUsd: number | null
  children: MicrosoftSeatRow[]
}

// why(invariant): a day nobody read has no point, never a zero; active and idle are null together when Microsoft gave no use that day.
export interface MicrosoftSeatDay {
  day: string
  seats: number
  active: number | null
  idle: number | null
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
  headline: string
  // why(invariant): a part of `headline`, copied exactly, for the page to stress; null when no idle count is known.
  headlineStrong: string | null
  seats: {
    total: number
    active: number | null
    idle: number | null
    idleIsEstimate: boolean
    namesHidden: boolean
    usdPerSeat: number | null
    idleMonthlyUsd: number | null
    reportRefreshDate: string | null
    // why(invariant): the seats come from the directory and the use from Microsoft's report, two reads that can fail apart, so each carries its own date; `stale` means Microsoft changed its usage report and nothing newer could be read.
    licencesReadAt: string
    stale: boolean
    rows: MicrosoftSeatRow[]
  } | null
  seatHistory: { since: string | null; days: MicrosoftSeatDay[] }
  // why(invariant): `asOf` is the last day of the month Microsoft gave credits per person for, and the figures stop there; `missingDays` counts the month's days that are over without any. With no such day at all, `credits` is null, never zero, because the company total can be there while the per-person read is not.
  credits: {
    asOf: string | null
    missingDays: number
    credits: MicrosoftCreditSplit | null
    usdPerCredit: number | null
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

// why(invariant): `settling` marks a day Microsoft may still correct; `credits` is null for a day it has not reported, which is a gap and never a zero.
export interface MicrosoftCreditDay {
  day: string
  credits: number | null
  settling: boolean
}

export interface MicrosoftServiceCredits {
  serviceId: string
  name: string
  credits: number
}

export interface MicrosoftCreditMarker {
  day: string
  title: string
}

export interface MicrosoftJobFunctionRow {
  key: string
  label: string
  people: number
  credits: number
  perPerson: number
}

export interface MicrosoftCreditsBody {
  connected: boolean
  month: string
  // why(invariant): the last day of the month Microsoft has reported; null when it has reported none, and then total is not a real zero.
  asOf: string | null
  total: number
  usd: number | null
  usdPerCredit: number | null
  missingDays: number
  services: MicrosoftServiceCredits[]
  days: MicrosoftCreditDay[]
  markers: MicrosoftCreditMarker[]
  // why(invariant): the rows carry their own last day and missing days, because the page loads them apart from its other per-person figures.
  jobFunctions: { fieldLabel: string; built: boolean; asOf: string | null; missingDays: number; rows: MicrosoftJobFunctionRow[] }
}

export const CREDIT_CHART_DAYS = 56

const SERVICE_NAMES: Record<string, string> = { cowork: 'Cowork', workiq: 'Work IQ', copilotchat: 'Copilot Chat', copilotstudio: 'Copilot Studio' }

export const microsoftServiceName = (id: string): string => SERVICE_NAMES[id.toLowerCase().replace(/[^a-z]/g, '')] ?? id
