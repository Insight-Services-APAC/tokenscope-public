import type { BudgetToolKey } from '../schemas/ai-budget'

export interface UnitForecastTool {
  tool: BudgetToolKey
  // why(invariant): null when OpenAI priced none of it; spendIncomplete says the amount is only the priced part.
  spentUsd: number | null
  spendIncomplete?: true
  forecastUsd: number | null
}

export interface UnitForecastMonth {
  month: string
  today: string
  settledThrough: string | null
  budgetUsd: number | null
  spentUsd: number | null
  spendIncomplete?: true
  forecastUsd: number | null
  passesBudgetOn: string | null
  byTool: UnitForecastTool[]
}

export interface UnitForecastDay {
  day: string
  cumulativeActualUsd: number | null
  cumulativeForecastUsd: number | null
  partial: boolean
}

export interface UnitForecastDaily {
  days: UnitForecastDay[]
  lastMonthCumulative: { dayOfMonth: number; cumulativeUsd: number }[]
}

export interface UnitForecastPastMonth {
  month: string
  actualUsd: number | null
  spendIncomplete?: true
  budgetUsd: number | null
}

export interface UnitForecastNextMonth {
  month: string
  baseForecastUsd: number | null
  budgetUsd: number | null
}

export interface UnitForecastModelRow {
  model: string
  tier: 'frontier' | 'workhorse' | 'lightweight' | 'specialised' | null
  usd: number
}

export interface UnitForecastModelMix {
  window: { from: string; to: string }
  windowMonths: number
  totalUsd: number
  frontierUsd: number
  frontierMonthlyUsd: number
  frontierShare: number | null
  topFrontierModel: string | null
  pricedFrontierUsd: number
  cheaperModelPriceRatio: number | null
  // why(invariant): each priced frontier (card, model) and its own saving per dollar moved, so a what-if that removes some of the frontier spend recomputes the saving from what is left.
  frontierGaps: Record<string, number>
  ratioMethod: string
  notPriced: string | null
  rows: UnitForecastModelRow[]
}

export interface UnitForecastTypicalPerson {
  tool: BudgetToolKey
  medianUsd: number
  people: number
}

export interface UnitForecastIncomplete {
  tool: BudgetToolKey
  kind: 'too-few-settled-days' | 'no-bill' | 'basis'
  reason: string
}

export interface UnitForecast {
  unitId: string
  month: UnitForecastMonth
  daily: UnitForecastDaily
  months: { past: UnitForecastPastMonth[]; next: UnitForecastNextMonth[] }
  modelMix: UnitForecastModelMix | null
  typicalPerActivePersonUsd: UnitForecastTypicalPerson[]
  incomplete: UnitForecastIncomplete[]
}
