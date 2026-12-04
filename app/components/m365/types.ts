export type M365Read = 'service' | 'funding' | 'balance' | 'seat_report'

export interface M365ReadState {
  read: M365Read
  permissionName: string
  gives: string
  permission: 'unknown' | 'granted' | 'missing' | 'error'
  checkedAt: string | null
  lastGoodAt: string | null
  stale: boolean
  schemaDetail: string | null
  lastError: string | null
  retryAfter: string | null
}

export interface M365TenantBody {
  tenant: { tenantId: string; displayName: string | null; connectedAt: string; backfill: { from: string; to: string; requestedAt: string | null } | null } | null
  reads: M365ReadState[]
  signInTenantId: string | null
  itRequest: string
  today: string
}

export interface M365Price {
  id: string
  kind: 'credit' | 'seat'
  effectiveMonth: string
  fundingClass: string | null
  usdPerUnit: number
  setAt: string
  setBy: string | null
}

export interface M365Chargeback {
  credits: number
  usd: number | null
  incomplete: string[]
  repricedOn: string | null
}

export interface M365Seats {
  readAt: string
  reportRefreshDate: string | null
  licencesReadAt: string | null
  seats: number | null
  idle: number | null
  idleIsEstimate: boolean
  namesHidden: boolean
  notInTokenScope: number | null
  monthlyUsd: number | null
  idleMonthlyUsd: number | null
}

export interface M365FinanceBody {
  connected: boolean
  month: string
  days: Array<{ day: string; state: 'provisional' | 'complete' | 'missing' | 'unavailable' | 'not-read'; credits: number | null }>
  services: Array<{ serviceId: string; credits: number }>
  serviceCredits: number
  missingDays: string[]
  provisionalDays: string[]
  funding: Array<{ fundingClass: string; credits: number; charged: boolean }>
  otherFundingClasses: string[]
  chargeback: M365Chargeback
  serviceMinusFunding: number | null
  runout:
    | { kind: 'projection'; dailyBurn: number; remaining: number; days: number; basisDays: string[] }
    | { kind: 'none'; reason: 'too-few-days' | 'no-funding' | 'no-prepaid-balance' | 'no-burn' }
    | null
  balance: { day: string | null; prepaidRemaining: number | null }
  seats: M365Seats | null
  stale: M365Read[]
}

export interface M365SummaryBody {
  connected: boolean
  month: string
  serviceCredits: number
  missingDays: number
  provisionalDays: number
  chargeback: M365Chargeback
  seats: M365Seats | null
  stale: boolean
  canOpenFullPage: boolean
}

export interface M365SeatUnit {
  orgUnitId: string | null
  unitName: string | null
  regionId: string | null
  seats: number
  idle: number | null
  monthlyUsd: number | null
  idleMonthlyUsd: number | null
}

export const formatCredits = (n: number) => `${Math.round(n).toLocaleString('en-US')} credits`
