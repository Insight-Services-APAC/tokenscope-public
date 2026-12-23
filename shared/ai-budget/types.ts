import type { ChargeGap } from '../usage/charge-gap'
import type { BudgetToolKey } from '../schemas/ai-budget'
import type { AiBudgetView } from '../alerts/budget-links'

export type { AiBudgetView }

export const AI_BUDGET_VIEW_ENDPOINTS: Record<AiBudgetView, string> = {
  overview: '/api/v1/ai-budget/summary',
  'by-tool': '/api/v1/ai-budget/tools',
  'by-unit': '/api/v1/ai-budget/units',
}

export interface AiBudgetClock {
  now: string
  today: string
  settled_through: string | null
}

export type SeriesBasis = 'billed-daily' | 'scaled-usage-shape' | 'scaled-service-credits' | 'monthly-lump'

export interface ForecastMonth {
  month: string
  state: 'billed' | 'current' | 'projected'
  metered_usd: number
  fixed_usd: number
  other_usd: number
  total_usd: number
  billed_found: boolean
  basis: string
}

export type ForecastNoneReason = 'fewer-than-14-settled-days' | 'no-settled-days-in-window' | 'year-not-started' | 'no-bill' | 'indicative-only'

export interface ToolForecast {
  tool: BudgetToolKey
  label: string
  estimated: boolean
  status: 'forecast' | 'none'
  reason: ForecastNoneReason | null
  settled_day_count: number
  settled_through: string | null
  daily_mean_usd: number | null
  months: ForecastMonth[]
  year_usd: number | null
  basis_current: string
  basis_later: string
  incomplete: string[]
}

export interface CompanyForecast {
  year_usd: number | null
  months: { month: string; total_usd: number }[]
  included: BudgetToolKey[]
  excluded: { tool: BudgetToolKey; label: string; reason: string }[]
  incomplete: string[]
}

export type DriverKind = 'rate-up' | 'pool-runout' | 'unused-seats'

export interface ForecastDriver {
  kind: DriverKind
  tool: BudgetToolKey
  title: string
  detail: string
  effect_usd: number
  figure: string
}

export type BudgetStatus = 'on-track' | 'over' | 'incomplete' | 'no-budget' | 'no-forecast'

export interface ToolStatus {
  tool: BudgetToolKey
  label: string
  estimated: boolean
  budget_year_usd: number | null
  spent_usd: number | null
  // why(invariant): the amount beside it is only what OpenAI priced; null is unknown. Present only then.
  spend_incomplete?: ChargeGap
  no_bill: boolean
  not_chargeable_note?: string | null
  indicative?: boolean
  forecast_year_usd: number | null
  status: BudgetStatus
  over_by_usd: number | null
  settled_through: string | null
}

export interface ChartDay {
  day: string
  settled: boolean
  anthropic: number
  github: number
  microsoft: number | null
  openai: number | null
  budget_line_usd: number | null
}

export interface ForecastLine {
  tool: BudgetToolKey
  from_day: string
  points: { day: string; cumulative_usd: number }[]
}

export interface KindOfWork {
  month: string
  lens: 'usage'
  note: string
  total_usd: number
  rows: { activity: string | null; label: string; usd: number }[]
}

export interface AiBudgetSummary {
  view: 'overview'
  year: number
  clock: AiBudgetClock
  lens: 'billed'
  consumption_note: string
  settle_rule: string
  budget: { set: boolean; year_usd: number | null; months_usd: (number | null)[] }
  spent: {
    billed_usd: number | null
    microsoft_estimated_usd: number | null
    codex_indicative_usd: number | null
    total_usd: number | null
    spend_incomplete?: ChargeGap
    includes_estimate: boolean
    by_tool: { tool: BudgetToolKey; label: string; usd: number | null; spend_incomplete?: ChargeGap; estimated: boolean }[]
  }
  month: { month: string; budget_usd: number | null; spent_usd: number | null; spend_incomplete?: ChargeGap; forecast_usd: number | null; days_left: number }
  months: {
    month: string
    state: 'billed' | 'current' | 'projected'
    budget_usd: number | null
    anthropic_usd: number | null
    github_usd: number | null
    microsoft_usd: number | null
    openai_usd: number | null
    spent_usd: number | null
    spend_incomplete?: ChargeGap
    forecast_usd: number | null
  }[]
  chart: { days: ChartDay[]; forecast: ForecastLine[]; notes: string[] }
  forecast: CompanyForecast
  tools: ToolStatus[]
  codex: CodexIndicative | null
  // why(provider): YYYY-MM, the first month OpenAI's bill was read for; present only when Codex was used in the year before it.
  openai_bill_from?: string
  // why(provider): YYYY-MM, each month since then with a day OpenAI's bill was not read in full for; present only when there is one.
  openai_missed_months?: string[]
  company_status: { status: BudgetStatus; over_by_usd: number | null }
  drivers: ForecastDriver[]
  drivers_unchecked: boolean
  unsettled_days: { tool: BudgetToolKey; days: string[] }[]
  incomplete: string[]
  kind_of_work: KindOfWork
  selected_tool: BudgetToolKey | null
}

export interface CodexIndicative {
  indicative_usd: number | null
  unpriced_months: string[]
  // why(provider): OpenAI's bill is read for the year but holds no price yet. Present only then; the amount is still indicative and in no billed total.
  bill_unpriced?: true
  note: string
}

export interface ToolPanelBase {
  tool: BudgetToolKey
  label: string
  shape: 'metered' | 'seats-plus-credits' | 'prepaid-then-payg' | 'indicative-usage'
  budget_year_usd: number | null
  spent_year_usd: number | null
  spend_incomplete?: ChargeGap
  no_bill: boolean
  not_chargeable_note?: string | null
  forecast_year_usd: number | null
  status: BudgetStatus
  over_by_usd: number | null
  forecast: ToolForecast
  month: { month: string; budget_usd: number | null; spent_usd: number | null; spend_incomplete?: ChargeGap; days_left: number }
  chart: { month: string; spent_usd: number | null; spend_incomplete?: ChargeGap; budget_usd: number | null }[]
}

export interface ClaudePanel extends ToolPanelBase {
  shape: 'metered'
  people_active_month: number
  seats_entered: number | null
}

export interface UnusedSeatRow {
  person: string
  teammate_id: string | null
  last_activity_at: string | null
  monthly_cost_usd: number | null
}

export interface GithubPanel extends ToolPanelBase {
  shape: 'seats-plus-credits'
  seats: {
    paid: number
    active: number
    unused: number
    age_unknown: number
    price_usd: number | null
    monthly_base_usd: number | null
    unused_monthly_usd: number | null
    window_days: number
  }
  seats_usd_year: number
  credits_usd_year: number
  unused_list: { rows: UnusedSeatRow[]; total: number; shown: number } | null
}

export interface MicrosoftPanel extends ToolPanelBase {
  shape: 'prepaid-then-payg'
  estimated: true
  month_funding: {
    month: string
    credits: number
    charged_usd: number | null
    split: { funding_class: string; credits: number; charged: boolean }[]
  }
  pool: { prepaid_remaining: number | null; balance_day: string | null; burn_per_day: number | null; run_out_in_days: number | null; run_out_day: string | null; runout_kind: string }
  services: { service_id: string; credits: number }[]
  idle: { window_days: number; seats: number | null; idle: number | null; is_estimate: boolean; idle_monthly_usd: number | null } | null
  missing_days: string[]
}

// why(provider): OpenAI once its bill is read: metered, with no people count.
export interface OpenaiBillPanel extends ToolPanelBase {
  shape: 'metered'
}

export interface CodexPanel extends ToolPanelBase {
  shape: 'indicative-usage'
  indicative: true
  codex: CodexIndicative
}

export interface AiBudgetTools {
  view: 'by-tool'
  year: number
  clock: AiBudgetClock
  selected_tool: BudgetToolKey | null
  panels: (ClaudePanel | GithubPanel | MicrosoftPanel | CodexPanel | OpenaiBillPanel)[]
  footer: {
    company_budget_usd: number | null
    tool_budgets_usd: number
    tools: { tool: BudgetToolKey; label: string; budget_usd: number | null }[]
    difference_usd: number | null
    direction: 'tools-exceed-company' | 'company-not-given-to-tools' | 'equal' | 'not-comparable'
    spent_usd: number | null
    spend_incomplete?: ChargeGap
    forecast_usd: number | null
    over_by_usd: number | null
    left_out: string[]
    not_chargeable?: { tool: BudgetToolKey; label: string; note: string }[]
  }
}

export type FigureClass = 'billed-homed' | 'pooled' | 'chargeback' | 'indicative'

export interface UnitFigure {
  tool: BudgetToolKey
  label: string
  class: FigureClass
  usd: number | null
  chargeable: boolean
  unclassified_usd: number
  estimated: boolean
  complete: boolean
}

export interface UnitRow {
  unit_id: string
  code: string
  name: string
  owners: string[]
  figures: UnitFigure[]
  billed_usd: number | null
  indicative_usd: number
  spent_usd: number | null
  spend_incomplete?: ChargeGap
  own_budget_usd: number | null
  project_budgets_usd: number | null
  project_budgets_label: 'project budgets (usage)' | null
  month_forecast_usd: number | null
  status: BudgetStatus
  over_by_usd: number | null
}

export interface UnallocatedLine {
  tool: BudgetToolKey
  label: string
  usd: number | null
  spend_incomplete?: ChargeGap
  class: FigureClass | 'company-line-remainder'
  estimated: boolean
  funding_report_behind: boolean
  signed_usd: number | null
}

export interface ToolReconciliation {
  tool: BudgetToolKey
  label: string
  total_usd: number | null
  units_usd: number | null
  unallocated_usd: number | null
  // why(invariant): one flag an amount: a known total can be the sum of two that are not.
  spend_incomplete?: ChargeGap
  units_incomplete?: ChargeGap
  unallocated_incomplete?: ChargeGap
}

export interface UnitPanel {
  unit_id: string
  month: string
  window: { from: string; to: string }
  figures: UnitFigure[]
  lens_note: string
  projects: { project_id: string | null; code: string | null; name: string; usd: number }[]
  projects_total: number
  people: {
    visible: boolean
    reason: string | null
    rows: { teammate_id: string; name: string; usd: number }[]
    total: number
    next_cursor: string | null
  }
}

export interface AiBudgetUnits {
  view: 'by-unit'
  year: number
  period: { kind: 'year' | 'month'; month: string | null; from: string; to: string }
  clock: AiBudgetClock
  clamped_to_owned_units: boolean
  copilot_mode: 'pool-utilisation' | 'chargeback'
  units: UnitRow[]
  unallocated: UnallocatedLine[] | null
  reconciliation: ToolReconciliation[] | null
  totals: { billed_usd: number | null; indicative_usd: number; spent_usd: number | null; spend_incomplete?: ChargeGap; budget_usd: number | null } | null
  incomplete: string[]
  partial_months: string[]
  microsoft_note: string | null
  forecast_note: string | null
  selected_unit: UnitPanel | null
}
