import type { ReportCoverageMeta } from '#shared/reports/types'
import type { LateFeed } from '#shared/usage/late-feeds'
import type { AttributionStallNote } from '#shared/usage/needs-you'
import type { AllowanceAsk } from '#shared/usage/allowance-ask'
import type { CodexPricing, CodexProviderRemainder } from '#shared/usage/openai-surface'
import type { MyProjectPart, RealCostSummary } from '#shared/schemas/my-month'

export interface HomeBucket {
  project_code: string
  display_name: string
  cost_usd: string
  at_least_usd?: string
  allocation_total_usd: string
  budget_share?: 'set' | 'sole' | 'even' | 'unset' | 'no-budget'
  assigned_only?: boolean
  ended?: boolean
  source?: string
}

export interface HomeUsage {
  coverage?: ReportCoverageMeta
  // why(provider): the person has Copilot usage of their own this month or last; `coverage` concerns nobody else.
  own_copilot_usage?: boolean
  month_to_date: string
  total_cost_usd: string
  // why(invariant): projects and no project together, rounded down from the unrounded sum, for a total that says "at least".
  total_floor_usd?: string
  buckets: HomeBucket[]
  unallocated: {
    total_cost_usd: string
    at_least_usd?: string
    untagged_cost_usd: string
    needs_tagging_count: number
    needs_tagging_sessions?: number
    needs_tagging_days?: number
    soft_cap_usd: string
  }
  headline: { month: string; run_rate: { days_elapsed: number; days_in_month: number }; quota?: { total_usd: string } | null }
  projects?: MyProjectPart[]
  real_cost?: RealCostSummary
  freshness_minutes_ago: number | null
  has_ever_emitted?: boolean
  attribution_stall?: AttributionStallNote | null
  late_feeds?: LateFeed[]
  codex?: { pricing?: CodexPricing }
  codex_provider?: CodexProviderRemainder
  // why(invariant): null when the server could not read the answer.
  allowance_ask?: AllowanceAsk | null
}
