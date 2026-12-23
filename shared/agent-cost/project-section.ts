import type { AgentKind } from './types'

export interface ProjectAgentsMonth {
  month: string
  label: string
  build_usd: string
  support_usd: string
  run_usd: string
  not_given_usd: string
  total_usd: string
  budget_usd: string | null
  partial: boolean
  partial_reason: 'filling' | 'undelivered' | null
  // why(invariant): true when some of the month's usage has no price, so its amounts are the least it cost.
  lower_bound: boolean
}

export interface ProjectAgentsRow {
  id: string
  name: string
  kind: AgentKind
  kind_label: string
  foundry_resource: string | null
  // why(security): the full Azure resource id, sent to platform admins only.
  foundry_resource_id?: string
  // why(invariant): null for a manual agent and for a Foundry agent none of whose days this month has a USD figure; never a made-up 0.00.
  run_usd: string | null
  no_per_agent_figure: boolean
  // why(invariant): 'some' means a day this month lacks a USD figure so run_usd is a floor, 'all' means none has one and run_usd is null; manual agents are 'none'.
  usd_gap: 'none' | 'some' | 'all'
}

export interface ProjectAgentsResponse {
  project: { code: string; display_name: string }
  headline: string
  total_usd: string
  run_usd: string
  complete: boolean
  incomplete: string[]
  still_filling_days: string[]
  months: ProjectAgentsMonth[]
  this_month: { label: string; agents: ProjectAgentsRow[]; people_usd: string; people_lower_bound: boolean; total_usd: string | null }
  first_day_label: string | null
  notes: string[]
}

export const AGENT_NOTE_OTHER_RESOURCE =
  'Cost Management does not tag calls an agent makes to a model in another Foundry resource, or Marketplace models such as Claude; those stay in Azure’s model cost and are not here.'
export const AGENT_NOTE_PEOPLES_TIME = 'People’s time is not here, on purpose. Hours and rates live in your timesheet or project system.'
