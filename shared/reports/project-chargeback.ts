import type { SpendLens } from '../usage/lens'
import type { ProviderState } from './types'
import type { ReportScopeGrants } from '../auth/report-visibility'

export interface ProjectChargebackDay {
  date: string
  cost_usd: string
}

export interface ProjectChargebackMemberContributors {
  members: {
    teammate_id: string
    display_name: string | null
    email: string
    cost_usd: string
  }[]
  member_count: number
}

export interface ProjectChargebackScopedContributors {
  named: {
    teammate_id: string
    display_name: string
    cost_usd: string
    is_active: boolean
    can_drill: boolean
  }[]
  remainder: { members: number; label: string; cost_usd: string }
  rows_total_usd: string
}

export interface ProjectChargeback<C> {
  total_usd: string
  series: ProjectChargebackDay[]
  contributors: C
  settling: ProviderState
}

export interface ProjectChargebackWindow {
  from: string
  to: string
  is_month: boolean
  month: string | null
  days_elapsed: number
  days_in_window: number
}

export interface MeProjectChargebackResponse {
  viewer: {
    role: string
    access: 'member' | 'cou-owner' | 'admin'
    budget_allocation_id: string | null
    budget_topup_allocation_id: string | null
    can_manage: boolean
    manager_name?: string | null
  }
  project: {
    id: string
    code: string
    display_name: string | null
    type: string
    wbs_code: string | null
    pursuit_outcome?: string | null
    end_date: string | null
    last_day: string | null
    ended: boolean
  }
  window: ProjectChargebackWindow
  lane: Extract<SpendLens, 'chargeback'>
  chargeback: ProjectChargeback<ProjectChargebackMemberContributors>
}

export interface ReportsProjectChargebackResponse {
  project: { id: string; code: string; display_name: string | null }
  admitted_by: ReportScopeGrants['project']
  scope: { src: string | null }
  window: ProjectChargebackWindow
  lane: Extract<SpendLens, 'chargeback'>
  chargeback: ProjectChargeback<ProjectChargebackScopedContributors>
}
