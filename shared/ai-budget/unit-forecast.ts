import type { BudgetToolKey } from '../schemas/ai-budget'

export interface UnitForecastTool {
  tool: BudgetToolKey
  spentUsd: number
  forecastUsd: number | null
}

export interface UnitForecastMonth {
  month: string
  today: string
  settledThrough: string | null
  budgetUsd: number | null
  spentUsd: number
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
  cheaperModelPriceRatio: number
  ratioMethod: string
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
