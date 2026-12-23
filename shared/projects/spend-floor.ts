export interface SpendGaps {
  lower_bound?: boolean | undefined
  agent_incomplete?: boolean | undefined
  dollars_incomplete?: string | null | undefined
  incomplete_reasons?: readonly string[] | undefined
}

// why(invariant): the one test for "this total leaves something out" (usage with no price, a month with no credit price, agent costs not delivered): such a total is a floor, so it reads "at least", rounded down, and no share of it is stated.
export const isSpendFloor = (g: SpendGaps | null | undefined): boolean =>
  g?.lower_bound === true || g?.agent_incomplete === true || !!g?.dollars_incomplete || (g?.incomplete_reasons?.length ?? 0) > 0
