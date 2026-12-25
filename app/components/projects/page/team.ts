import type { MemberContribution, VelocityState } from '#shared/schemas/usage'
import type { StatedAmount } from '#shared/projects/people-list'
import type { AssignedFreshness } from '#shared/usage/assigned-freshness'
import type { TeamChange } from '#shared/schemas/project-team-change'
import type { ProviderState, ReportCoverageMeta } from '#shared/reports/types'
import type { MeProjectChargebackResponse } from '#shared/reports/project-chargeback'
import { codexUsdText } from '../../ai-budget/view-state'
import type { M365Session } from '../ProjectTools.vue'

export interface AssignedLine {
  assignment_id: string
  units: string[]
  named_count: number
  covered_count: number
  from_day: string
  to_day: string | null
  people: number
  cost_usd: string | null
  lower_bound?: true
}

export interface ProjectResp {
  project: {
    id: string
    code: string
    display_name: string
    type: string
    wbs_code: string | null
    pursuit_outcome?: string | null
    end_date: string | null
    last_day?: string | null
    ended: boolean
  }
  viewer: {
    role: 'manager' | 'member'
    access: 'member' | 'cou-owner' | 'admin'
    budget_allocation_id: string | null
    budget_topup_allocation_id: string | null
    can_manage: boolean
    manager_name?: string | null
  }
  window: {
    from: string
    to: string
    is_month: boolean
    month: string | null
    days_elapsed: number
    days_in_window: number
  }
  budget: {
    window_cost_usd: string
    allocation_usd: string
    dollars_incomplete?: string
    agent_incomplete?: boolean
    lower_bound?: true
    agent_cost_usd?: string
  }
  m365_sessions?: M365Session[]
  velocity: VelocityState
  lane_coverage: {
    otel_usd: string
    reconciled_usd: string
    assigned_usd: string
    assigned_people: number
    member_ingest_only_usd: string
    member_ingest_only_tools: string[]
  }
  team: {
    members: MemberContribution[]
    member_count: number
    change?: TeamChange
    assigned: AssignedLine[]
    rest?: StatedAmount | null
    others?: StatedAmount | null
    assigned_other?: ({ assignments: number } & StatedAmount) | null
    assigned_usd: string
    assigned_lower_bound?: true
    assigned_people: number
    assigned_freshness?: AssignedFreshness | null
  }
  copilot_by_repository: { bound_repositories: number; lines: { month: string; repository: string | null; cost_usd: string }[] }
  copilot_surfaces?: { surface: string; label: string; cost_usd: string }[] | null
  untagged_pressure: { conversations: number; cost_usd: string; tokens: number }
  providerStates: ProviderState[]
  coverage: ReportCoverageMeta | null
  lane?: 'usage'
}

export type ProjectChargebackResp = MeProjectChargebackResponse

export const statedText = (a: StatedAmount): string => codexUsdText(Number(a.cost_usd), a.lower_bound === true)

export function showAssignedNote(f: AssignedFreshness | null | undefined, people: number): boolean {
  if (!f) return false
  return people > 0 || f.state !== 'current'
}
