import type { AgentCostIncomplete } from '../agent-cost/types'

export type SystemScope =
  | { kind: 'regions'; regionIds: string[] }
  | { kind: 'projects'; projectIds: string[] }

export const FEED_MAX_WINDOW_DAYS = 62
export const FEED_DEFAULT_PAGE = 200
export const FEED_MAX_PAGE = 1000
// why(invariant): one address reaches about 20 calls a minute (the edge allows 100 per address per 5 minutes), so a higher per-identity limit could not be used from one host.
export const DEFAULT_RATE_LIMIT_PER_MINUTE = 10
export const MAX_RATE_LIMIT_PER_MINUTE = 20

export interface FeedAttributedRow {
  tool: string
  kind_of_work: string | null
  cost_usd: string
}

export interface FeedBilledRow {
  tool: string
  cost_usd: string
}

export interface FeedDay {
  day: string
  attributed: FeedAttributedRow[]
  billed: FeedBilledRow[]
}

// why(invariant): agent run cost is the Azure figure, neither lane, so it rides beside the days and is never part of attributed or billed.
export interface FeedAgentRow {
  day: string
  kind: 'agent-run-cost'
  agent: string
  foundry_resource: string | null
  kind_of_work: null
  cost_usd: string | null
  incomplete: boolean
}

export interface FeedAgentCost {
  rows: FeedAgentRow[]
  incomplete: AgentCostIncomplete[]
}

export interface FeedAgentCoverage {
  delivered_through: string | null
  still_filling_days: string[]
  incomplete: boolean
}

export interface FeedProject {
  code: string
  name: string
  region_code: string
  dollars_incomplete?: string
  days: FeedDay[]
  agent_cost?: FeedAgentCost
  agent_cost_coverage?: FeedAgentCoverage
}

export interface FeedNotOnAProject {
  anthropic_usd: string
  github_usd: string
  openai_usd?: string | null
  openai_complete?: boolean
  billed_usd: string
  github_chargeback_enabled: boolean
  github_partial_months: string[]
}

export type NotOnAProjectReason = 'project_scope' | 'filtered' | 'see_first_page'

export interface ProjectCostFeed {
  window: { from: string; to: string }
  as_of: string
  settled_through: {
    billed: { anthropic: string | null; github: string | null }
    attributed_counted_through: string | null
  }
  projects: FeedProject[]
  next_after: string | null
  not_on_a_project: FeedNotOnAProject | null
  not_on_a_project_reason: NotOnAProjectReason | null
}

export interface SystemClientRow {
  id: string
  name: string
  description: string | null
  token_hint: string
  scope_kind: 'regions' | 'projects'
  regions: { id: string; code: string; display_name: string }[]
  projects: { id: string; code: string; display_name: string }[]
  rate_limit_per_minute: number
  created_at: string
  created_by_name: string | null
  revoked_at: string | null
  last_used_at: string | null
}
