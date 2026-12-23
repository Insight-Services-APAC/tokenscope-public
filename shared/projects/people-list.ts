import { codexLowerBoundUsd } from '../usage/openai-surface'

// why(invariant): up to eight people are listed whole; a longer list shows the five largest and one line for the rest. The server states what the rest cost, so both sides cut the list at the same place.
export const PEOPLE_WHOLE = 8
export const PEOPLE_TOP = 5

export interface StatedAmount {
  cost_usd: string
  lower_bound?: true
}

export interface PersonSpend {
  usd: number
  unpriced?: boolean | null
}

const toCents = (usd: number | string): number => Math.round(Number(usd) * 100)

// why(invariant): one amount for one or more people, from their exact dollars: with a price missing it is a floor, rounded down once, never a sum of rounded parts.
export function statedAmount(...rows: readonly PersonSpend[]): StatedAmount {
  const usd = rows.reduce((n, r) => n + r.usd, 0)
  return rows.some((r) => r.unpriced) ? { cost_usd: codexLowerBoundUsd(usd).toFixed(2), lower_bound: true } : { cost_usd: usd.toFixed(2) }
}

// why(invariant): the line for people not listed one by one. Beside a firm total it takes the cents that rounding the other lines leaves over, so the list adds up; only what rounding can explain (half a cent for each line) is taken in, so a larger gap stays visible. A floor adds up to nothing, so it is only its own people's sum. The line never goes below zero: people of under a cent each can round to more than they cost.
export function remainingAmount(rows: readonly PersonSpend[], total: { usd: string; floor: boolean }, otherLines: readonly string[]): StatedAmount {
  const own = statedAmount(...rows)
  if (total.floor || own.lower_bound) return own
  const over = toCents(total.usd) - otherLines.reduce((n, l) => n + toCents(l), 0) - toCents(own.cost_usd)
  return Math.abs(over) <= (otherLines.length + 1) / 2 ? { cost_usd: (Math.max(0, toCents(own.cost_usd) + over) / 100).toFixed(2) } : own
}

// why(invariant): the people past the first five of a long list, in the list's own order; a list shown whole has no such line.
export function restOfPeople(rows: readonly PersonSpend[], total: { usd: string; floor: boolean }, otherLines: readonly string[]): StatedAmount | null {
  if (rows.length <= PEOPLE_WHOLE) return null
  return remainingAmount(rows.slice(PEOPLE_TOP), total, [...otherLines, ...rows.slice(0, PEOPLE_TOP).map((r) => statedAmount(r).cost_usd)])
}
