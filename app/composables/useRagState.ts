export type RagSeverity = 'green' | 'amber' | 'red'

export function ragOf(pct: number): RagSeverity {
  if (pct >= 0.9) return 'red'
  if (pct >= 0.75) return 'amber'
  return 'green'
}

export function ragLabel(pct: number): string {
  if (pct > 1) return 'Over'
  if (pct >= 0.9) return 'Critical'
  if (pct >= 0.75) return 'Watch'
  return 'Healthy'
}

export function useRagState(pct: () => number) {
  const sev = ragOf(pct())
  return { sev }
}

export type BudgetPace =
  | 'no-budget' | 'not-started' | 'too-early' | 'healthy' | 'warning' | 'pace-over' | 'over'

const PACE_WARNING_AT = 0.85

export const PACE_MIN_DAYS = 3

export function projectedMonthEnd(
  spendUsd: number,
  daysElapsed: number,
  daysInMonth: number,
): number | null {
  if (daysElapsed < PACE_MIN_DAYS) return null
  if (!(daysInMonth > 0)) return null
  const elapsed = Math.min(Math.max(daysElapsed, 1), daysInMonth) / daysInMonth
  return spendUsd / elapsed
}

export function budgetPace(
  spendUsd: number,
  allocationUsd: number,
  daysElapsed: number,
  daysInMonth: number,
): BudgetPace {
  if (!(allocationUsd > 0)) return 'no-budget'
  if (!(spendUsd > 0)) return 'not-started'
  const usedPct = spendUsd / allocationUsd
  if (usedPct > 1) return 'over'
  if (daysElapsed < PACE_MIN_DAYS) return 'too-early'
  const projected = projectedMonthEnd(spendUsd, daysElapsed, daysInMonth)
  const projectedPct = (projected ?? spendUsd) / allocationUsd
  if (projectedPct > 1) return 'pace-over'
  if (projectedPct >= PACE_WARNING_AT) return 'warning'
  return 'healthy'
}

export function budgetPaceLabel(pace: BudgetPace): string {
  if (pace === 'over') return 'Over'
  if (pace === 'pace-over') return 'On pace to exceed'
  if (pace === 'warning') return 'Warning'
  if (pace === 'healthy') return 'Healthy'
  if (pace === 'not-started') return 'Not started'
  if (pace === 'too-early') return 'Too early'
  return 'No budget set'
}

export function budgetPaceKind(pace: BudgetPace): 'rag-green' | 'rag-amber' | 'rag-red' | 'neutral' {
  if (pace === 'over') return 'rag-red'
  if (pace === 'pace-over') return 'rag-amber'
  if (pace === 'warning') return 'rag-amber'
  if (pace === 'healthy') return 'rag-green'
  return 'neutral'
}
