import type { ProjectModelRow } from './usage'

// why(invariant): `lower_bound` when some of the row's usage has no price (a floor, "Unknown" at 0.00), `under_cent` when it cost something but less than the cent it is stated in.
export interface RowAmount {
  cost_usd: string
  lower_bound?: true
  under_cent?: true
}

export interface CloseOutKindRow extends RowAmount {
  activity: string | null
  label: string
  tokens: number
}

// why(rbac): named rows exist only for a viewer who may read per-person figures on the project (a member); everyone else reads the counts and the totals.
export interface CloseOutMemberRow extends RowAmount {
  display_name: string | null
  email: string
  tokens: number
  active_days: number
  // why(invariant): null while any person's or assignment's usage has no price.
  share_pct: number | null
}

export interface ProjectCloseOutResponse {
  project: {
    id: string
    code: string
    display_name: string
    type: string
    wbs_code: string | null
    end_date: string | null
  }
  window: {
    from: string
    to: string
    days: number
    last_spend_day: string | null
    settled_through?: string
    left_out_day?: string | null
  }
  spend: {
    total_usd: string
    people_usd: string
    people_lower_bound?: true
    agent_run_usd: string
    agent_run_lower_bound?: true
    agent_run_under_cent?: true
    tokens: number
    budget_usd: string | null
    used_pct: number | null
    sentence: string
    dollars_incomplete?: string
    lower_bound?: true
  }
  people: { contributors: number; assigned_people: number; sessions: number }
  untagged: { conversations: number; cost_usd: string; tokens: number }
  by_kind: CloseOutKindRow[]
  by_model: (ProjectModelRow & RowAmount)[]
  members: CloseOutMemberRow[]
  assigned_usd: string
  assigned_lower_bound?: true
  assigned_under_cent?: true
  viewer: { names_visible: boolean }
}

export const CLOSE_OUT_CSV_HEADER = 'section,name,email,cost_usd,tokens,share_pct,count,model_id'

export const STATEMENT_MAX_DAYS = 1830
