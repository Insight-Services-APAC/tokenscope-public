import type { CodexPricing, CodexProviderRemainder } from '#shared/usage/openai-surface'
import type { ByTool } from '#shared/usage/by-tool'
import type { LateFeed } from '#shared/usage/late-feeds'
import type { AttributionStallNote } from '#shared/usage/needs-you'
import type { AllowanceAsk } from '#shared/usage/allowance-ask'
import type { SpendLens } from '#shared/usage/lens'
import type { AssignedFreshness } from '#shared/usage/assigned-freshness'
import type { InsightTrial } from '#shared/usage/insight-trial'
import type { ProviderState, ReportCoverageMeta } from '#shared/reports/types'
import type { DaySpend, Finding, ModelDaySpend, ModelSpend, RunRate, TokenTypeSpend } from '#shared/schemas/usage'
import type { MeHeroTileWire, MeHeroWindowWire } from '../me/hero-wire'
import type { LensDisclosureData } from '../me/LensDisclosure.vue'

export type QuotaProjection =
  | { state: 'no-quota' }
  | { state: 'no-spend' }
  | { state: 'exhausted'; over_usd: string }
  | { state: 'projected'; date: string }
  | { state: 'not-at-this-pace' }
  | { state: 'shared' }

export interface Headline {
  lane: SpendLens
  month: string
  mtd_usd: string | null
  charge_incomplete?: true
  // why(invariant): no month-end estimate for a charge with no price.
  run_rate: Omit<RunRate, 'projected_month_end_usd'> & { projected_month_end_usd: string | null }
  quota: {
    total_usd: string
    base_allowance_usd: string
    allocation_usd: string
    quota_is_guide?: true
    projection: QuotaProjection
    counted?: { usd: string; assigned_usd: string; run_rate: RunRate }
  } | null
}

export interface WhereItWentRow {
  project_id: string
  code: string
  display_name: string
  mine_usd: string
  mine_at_least_usd?: string
  project_total_usd?: string
  project_total_lower_bound?: true
  is_member: boolean
  allocation_usd?: string | null
  totals_freshness?: AssignedFreshness
  assigned?: true
}

export interface ConsumptionResp {
  by_tool?: ByTool
  copilot_reported?: boolean
  codex?: {
    tokens: number
    estimated_usd: string | null
    attributed_usd?: string | null
    openai_credit_estimate?: string | null
    pricing?: CodexPricing
  }
  codex_provider?: CodexProviderRemainder
  headline: Headline
  disclosure: LensDisclosureData
  month: {
    spend_usd: string
    tokens: number
    quota_usd: string
    base_allowance_usd: string
    allocation_usd: string
    quota_used_usd?: string
    quota_assigned_usd?: string
    quota_is_guide?: boolean
    run_rate: RunRate
  }
  window_days: number
  series: DaySpend[]
  series_incomplete?: true
  series_by_model: ModelDaySpend[]
  mix: {
    by_model: ModelSpend[]
    by_token_type: TokenTypeSpend[]
    buckets: { project_code: string; display_name: string; cost_usd: string; at_least_usd?: string }[]
    tagged_spend: { activity: string; cost_usd: string }[]
    unallocated: {
      total_cost_usd: string
      at_least_usd?: string
      untagged_cost_usd: string
      needs_tagging_count: number
      needs_tagging_sessions?: number
      needs_tagging_days?: number
    }
  }
  fidelity: { window_cost_usd: string; advisory_cost_usd: string }
  insights: Finding[]
  trials?: InsightTrial[]
  freshness_minutes_ago: number | null
  aggregate_refreshed_minutes_ago: number | null
  hero_tiles?: { window: MeHeroWindowWire; tiles: MeHeroTileWire[] }
  provider_truth: { month: string; mtd_usd: string; run_rate: RunRate }
  page_freshness: {
    telemetry_minutes_ago: number | null
    aggregate_minutes_ago: number | null
    provider_feed_minutes_ago: number | null
    worst_minutes_ago: number | null
  }
  attribution_stall?: AttributionStallNote | null
  late_feeds?: LateFeed[]
  providerStates?: ProviderState[]
  coverage?: ReportCoverageMeta | null
  // why(provider): the person has Copilot usage of their own this month or last; `coverage` concerns nobody else.
  own_copilot_usage?: boolean
  // why(invariant): null when the server could not read the answer.
  allowance_ask?: AllowanceAsk | null
  where_it_went?: {
    total_usd: string
    untagged_usd: string
    untagged_at_least_usd?: string
    totals_freshness?: AssignedFreshness | null
    no_project?: {
      worklist_usd: string
      activity_tagged_usd: string
      dismissed_usd: string
      untaggable_usd: string
      frozen_usd?: string
    }
    rows: WhereItWentRow[]
  }
}
