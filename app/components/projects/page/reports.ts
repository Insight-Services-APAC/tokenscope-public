import type { StatedAmount } from '#shared/projects/people-list'
import type { AssignedFreshness } from '#shared/usage/assigned-freshness'
import type { ProviderState, ReportCoverageMeta } from '#shared/reports/types'
import type { ReportsProjectChargebackResponse } from '#shared/reports/project-chargeback'

export interface ProjectReportsResp {
  project: { id: string; code: string; display_name: string }
  admitted_by: string
  scope: { src: string | null }
  window: {
    from: string
    to: string
    is_month: boolean
    month: string
    days_elapsed: number
    days_in_window: number
  }
  budget: {
    window_cost_usd: string
    allocation_usd: string
    dollars_incomplete?: string
    agent_incomplete?: true
    lower_bound?: true
    agent_cost_usd?: string
  }
  contribution: {
    named: {
      teammate_id: string
      display_name: string
      cost_usd: string
      is_active: boolean
      can_drill?: boolean
      lower_bound?: true
    }[]
    rest?: StatedAmount | null
    remainder: { members: number; label: string } & StatedAmount
    assigned: {
      assignment_id: string
      units: string[]
      named_count: number
      covered_count: number
      from_day: string
      to_day: string | null
      people: number
      cost_usd: string | null
      lower_bound?: true
    }[]
    assigned_usd: string
    assigned_lower_bound?: true
    assigned_people: number
    assigned_freshness?: AssignedFreshness | null
    rows_total_usd: string
  }
  meta: { providerStates: ProviderState[]; coverage: ReportCoverageMeta | null }
  lane?: 'usage'
}

export type ProjectReportsChargebackResp = ReportsProjectChargebackResponse
