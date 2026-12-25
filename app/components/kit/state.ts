export type BudgetState = 'over' | 'heading-over' | 'on-budget' | 'under' | 'within-part' | 'over-part' | 'rising'

export const BUDGET_STATE_LABEL: Record<BudgetState, string> = {
  over: 'Over',
  'heading-over': 'Heading over',
  'on-budget': 'On budget',
  under: 'Under budget',
  'within-part': 'Within my part',
  'over-part': 'Over my part',
  rising: 'Rising fast',
}

const NEAR_BUDGET = 0.85

// why(invariant): "my part" and a project's budget never share words, so a person's own page cannot read as the project's state.
export function budgetState(used: number, forecast: number | null, budget: number | null, mine = false): BudgetState | null {
  if (budget === null || budget < 0) return null
  if (used > budget) return mine ? 'over-part' : 'over'
  const end = forecast ?? used
  if (end > budget) return 'heading-over'
  if (mine) return 'within-part'
  return end >= budget * NEAR_BUDGET ? 'on-budget' : 'under'
}
