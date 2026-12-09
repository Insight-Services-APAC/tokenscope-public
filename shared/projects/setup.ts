import type { GettingStarted } from './getting-started'

export interface BudgetEndRenewal {
  monthly_usd: string
  total_usd: string
  months: number
  from: string
  until: string
  first_day: string
  last_day: string
  recent: { months: number; average_usd: string } | null
}

export interface BudgetEndAlert {
  last_budget_day: string
  project_last_day: string
  days_left: number
  renewal: BudgetEndRenewal
}

export interface ProjectSetupResponse {
  today: string
  settled_through: string
  budget_end: BudgetEndAlert | null
  getting_started: GettingStarted | null
}
