import type { SpendCube } from './my-month'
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
  // why(invariant): on a frame of several months, the UTC month (YYYY-MM) the change takes effect in, which can follow the day it happened; budget_after_usd is then that month's budget a month.
  month?: string
}

export interface OutlookChart {
  frame_kind: 'project' | 'month'
  days_total: number
  actual: OutlookChartPoint[]
  pace_end_usd: number | null
  forecast: { from: { x: number; usd: number }; to: { x: number; usd: number } } | null
  budget_usd: number | null
  budget_start_usd?: number
  // why(invariant): only on a frame of several months whose budget history rebuilds the frame budget: the running total of each month's amount, a point at each month's start (x in frame days), ending at budget_usd.
  budget_running?: { x: number; usd: number }[]
  budget_changes?: OutlookBudgetChange[]
  labels: { start: string; today: string; end: string }
  aria_label: string
  table: { label: string; spent_usd: string; pace_usd: string | null }[]
}

export interface OutlookKindRow {
  activity: string | null
  label: string
  cost_usd: string
  lower_bound?: true
  // why(invariant): priced, and less than the cent the amount can state, so it is not read as free.
  under_cent?: true
}

export interface OutlookToolRow {
  tool: string
  label: string
  total_usd: string
  // why(invariant): some of this tool's usage had no price, so its amount is a floor, as its models are when the row is opened.
  lower_bound?: true
  under_cent?: true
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
  // why(invariant): present when the spend leaves out usage with no price: used_usd and used_pct are floors and the sentence says "at least".
  lower_bound?: true
  agents_linked?: number
  agent_still_filling?: string[]
  parts?: CostPartRow[]
  viewer: { can_decide: boolean }
  requests: OutlookRequests | null
  // why(invariant): the people's spend of the frame (agent run cost is not in it), by day, or by month when the frame is longer than 92 days; it names a person only where the viewer may see names.
  cube: SpendCube
  // why(rbac): each listed person's own part of this month's budget, keyed as in cube.people: everyone's for a manager or decider, only their own for another member, none on the reports route or for a frame that is not this month.
  person_parts: { person: string; part_usd: string }[]
  // why(invariant): the whole calendar month before the frame's month; null when the project did not exist then, at_least when some of it has no price.
  previous_month: { month: string; usd: string; at_least: boolean } | null
}
