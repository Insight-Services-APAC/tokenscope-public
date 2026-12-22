import type { ProjectModelRow } from './usage'

export interface CloseOutKindRow {
  activity: string | null
  label: string
  cost_usd: string
  tokens: number
}

// why(rbac): named rows exist only for a viewer who may read per-person figures on the project (a member); everyone else reads the counts and the totals.
export interface CloseOutMemberRow {
  display_name: string | null
  email: string
  cost_usd: string
  tokens: number
  active_days: number
  share_pct: number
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
    agent_run_usd: string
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
  by_model: ProjectModelRow[]
  members: CloseOutMemberRow[]
  assigned_usd: string
  viewer: { names_visible: boolean }
}

export const CLOSE_OUT_CSV_HEADER = 'section,name,email,cost_usd,tokens,share_pct,count,model_id'

export const STATEMENT_MAX_DAYS = 1830
