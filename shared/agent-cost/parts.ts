export type CostPartKey = 'build' | 'support' | 'run' | 'not-given'

export const COST_PART_KEYS: readonly CostPartKey[] = ['build', 'support', 'run', 'not-given']

export const COST_PART_LABEL: Record<CostPartKey, string> = {
  build: 'Building and changing',
  support: 'Supporting and running',
  run: "Agents' run cost",
  'not-given': 'Kind of work not given',
}

export interface CostPartRow {
  part: CostPartKey
  label: string
  cost_usd: string
  lower_bound?: true
  under_cent?: true
}
