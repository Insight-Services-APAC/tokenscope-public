import type { BudgetRequestRow } from './project-budget'
import type { CostPartRow } from '../agent-cost/parts'

export const OUTLOOK_NO_KIND_LABEL = 'Kind of work not given'

export const OUTLOOK_BASES = ['tagged', 'default', 'assignment', 'other'] as const
export type OutlookBasis = (typeof OUTLOOK_BASES)[number]

export const OUTLOOK_BASIS_LABEL: Record<OutlookBasis, string> = {
  tagged: 'tagged by session',
  default: 'own default project',
  assignment: 'by assignment',
  other: 'placed another way',
}

export interface OutlookChartPoint {
  x: number
  usd: number
  partial: boolean
}

export interface OutlookBudgetChange {
  day: string
  x: number
  label: string
  amount_usd: string
  budget_after_usd: string
  kind: 'top-up' | 'edit' | 'ended' | 'started'
  via: 'request' | 'direct'
  asked_by: string | null
  approved_by: string | null
}

export interface OutlookChart {
  frame_kind: 'project' | 'month'
  days_total: number
  actual: OutlookChartPoint[]
  pace_end_usd: number | null
  forecast: { from: { x: number; usd: number }; to: { x: number; usd: number } } | null
  budget_usd: number | null
  budget_start_usd?: number
  budget_changes?: OutlookBudgetChange[]
  labels: { start: string; today: string; end: string }
  aria_label: string
  table: { label: string; spent_usd: string; pace_usd: string | null }[]
}

export interface OutlookKindRow {
  activity: string | null
  label: string
  cost_usd: string
}

export interface OutlookToolRow {
  tool: string
  label: string
  total_usd: string
  bases: { basis: OutlookBasis; label: string; cost_usd: string }[]
}

export interface OutlookRequests {
  items: BudgetRequestRow[]
  total_usd: string
  leaves_usd: string | null
  leaves_line: string | null
}

export interface BudgetRequestPrefill {
  amount_usd: string
  reason: string
}

export interface ProjectOutlookResponse {
  project: { id: string; code: string; display_name: string; ended: boolean }
  frame: {
    kind: 'project' | 'month'
    from: string
    to: string
    today: string
    since_label: string
    days_total: number
    days_gone: number
    last_spend_day?: string | null
    closed_month?: string
    range_note?: string
  }
  sentence: string
  used_usd: string
  budget_usd: string | null
  used_pct: number | null
  time_gone_pct: number
  forecast_end_usd: string | null
  budget_request_prefill: BudgetRequestPrefill | null
  chart: OutlookChart
  by_kind: OutlookKindRow[]
  by_tool: OutlookToolRow[]
  dollars_incomplete?: string
  incomplete_reasons?: string[]
  agents_linked?: number
  agent_still_filling?: string[]
  parts?: CostPartRow[]
  viewer: { can_decide: boolean }
  requests: OutlookRequests | null
}
