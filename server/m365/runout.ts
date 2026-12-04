export const RUNOUT_WINDOW_DAYS = 7
export const RUNOUT_MIN_DAYS = 3
// why(invariant): one admin item per threshold, each raised once and cleared when the projection moves back out past it (spec section 4).
export const RUNOUT_ALERT_DAYS = [14, 7] as const
export const runoutAlertKey = (threshold: number): string => `m365-prepaid-runout:${threshold}`

export const CHARGED_FUNDING_CLASSES = ['prepaid', 'overage'] as const

export type RunoutResult =
  | { kind: 'projection'; dailyBurn: number; remaining: number; days: number; basisDays: string[] }
  | { kind: 'none'; reason: 'too-few-days' | 'no-funding' | 'no-prepaid-balance' | 'no-burn' }

export function prepaidRunout(input: {
  settledDays: ReadonlyArray<{ day: string; credits: number }>
  funding: Readonly<Record<string, number>>
  prepaidRemaining: number | null
}): RunoutResult {
  const window = [...input.settledDays].sort((a, b) => (a.day < b.day ? 1 : -1)).slice(0, RUNOUT_WINDOW_DAYS)
  if (window.length < RUNOUT_MIN_DAYS) return { kind: 'none', reason: 'too-few-days' }
  const prepaid = input.funding.prepaid ?? 0
  const overage = input.funding.overage ?? 0
  if (prepaid + overage <= 0) return { kind: 'none', reason: 'no-funding' }
  if (input.prepaidRemaining === null) return { kind: 'none', reason: 'no-prepaid-balance' }
  const share = prepaid / (prepaid + overage)
  const mean = window.reduce((a, d) => a + d.credits, 0) / window.length
  const dailyBurn = mean * share
  if (dailyBurn <= 0) return { kind: 'none', reason: 'no-burn' }
  const remaining = Math.max(0, input.prepaidRemaining)
  return { kind: 'projection', dailyBurn, remaining, days: remaining / dailyBurn, basisDays: window.map((d) => d.day) }
}
