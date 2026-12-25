import { niceCeil } from '../ai-budget/chart-geometry'

export interface MoneyScale {
  top: number
  ticks: number[]
}

// why(invariant): the step is 1, 2, 2.5 or 5 times a power of ten, so every gridline is a round amount, and at least a cent, so no two gridlines read the same; the top is the first such line at or above the largest value.
export function moneyScale(max: number, intervals = 4): MoneyScale {
  const step = Math.ceil(niceCeil(Math.max(0, max) / intervals) * 100 - 1e-9) / 100
  const count = Math.max(1, Math.ceil(max / step - 1e-9))
  return { top: step * count, ticks: Array.from({ length: count + 1 }, (_, i) => Math.round(step * i * 100) / 100) }
}
