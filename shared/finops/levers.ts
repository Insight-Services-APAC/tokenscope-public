export const DOLLAR_LEVERS = ['R1', 'R9', 'R2', 'R5', 'R4', 'R3'] as const
export type DollarLever = (typeof DOLLAR_LEVERS)[number]

export const PEOPLE_ONLY_LEVERS = ['R6', 'R7', 'R8'] as const
export type PeopleOnlyLever = (typeof PEOPLE_ONLY_LEVERS)[number]

export type PracticeLever = DollarLever | PeopleOnlyLever

export const PRACTICE_LEVERS: readonly PracticeLever[] = [...DOLLAR_LEVERS, ...PEOPLE_ONLY_LEVERS]

export const LEVER_NAMES: Record<PracticeLever, string> = {
  R1: 'Model routing',
  R2: 'Context discipline',
  R3: 'Cache reuse',
  R4: 'Output filtering',
  R5: 'Effort and thinking',
  R6: '/clear between tasks',
  R7: 'Tool surface',
  R8: 'Plan before execute',
  R9: 'Subagents on a cheaper model',
}

export const PROJECT_LEVER_COLUMNS = [
  { key: 'R1', label: 'R1', levers: ['R1'] },
  { key: 'R2R3', label: 'R2/R3', levers: ['R2', 'R3'] },
  { key: 'R4', label: 'R4', levers: ['R4'] },
  { key: 'R5', label: 'R5', levers: ['R5'] },
  { key: 'R9', label: 'R9', levers: ['R9'] },
] as const satisfies ReadonlyArray<{ key: string; label: string; levers: readonly DollarLever[] }>

export type ProjectLeverColumn = (typeof PROJECT_LEVER_COLUMNS)[number]['key']

export const PROJECT_LEVER_NAMES: Record<ProjectLeverColumn, string> = {
  R1: 'R1 Model routing',
  R2R3: 'R2/R3 Context discipline and cache reuse',
  R4: 'R4 Output filtering',
  R5: 'R5 Effort and thinking',
  R9: 'R9 Subagents on a cheaper model',
}

export const FINDING_DOLLAR_LEVER: Readonly<Record<string, DollarLever>> = {
  'frontier-overreliance': 'R1',
  'subagents-on-frontier': 'R9',
  'cache-write-churn': 'R2',
  'thinking-on-routine-work': 'R5',
  'aux-overhead': 'R4',
  'cache-hit-starvation': 'R3',
}

export const LICENCE_LEVERS = ['github-copilot-seats', 'm365-copilot-seats'] as const
export type LicenceLever = (typeof LICENCE_LEVERS)[number]

export const LICENCE_LEVER_NAMES: Record<LicenceLever, string> = {
  'github-copilot-seats': 'Licence: idle GitHub Copilot seats',
  'm365-copilot-seats': 'Licence: idle Microsoft 365 Copilot seats',
}

export const LICENCE_IDLE_DAYS: Record<LicenceLever, number> = {
  'github-copilot-seats': 30,
  'm365-copilot-seats': 28,
}

export const FINOPS_WINDOW_DAYS = 28

// why(invariant): savings are quoted a month and spend is read over the window, so spend is scaled as the detectors scale their window (30 days a month) before the two are compared.
export const WINDOW_TO_MONTH = 30 / FINOPS_WINDOW_DAYS

// why(invariant): the smallest campaign audience: My usage shows members their group's figures, and under five one person's could be picked out.
export const CAMPAIGN_MIN_AUDIENCE = 5

export const RANGE_LOW_FACTOR = 0.5

export const ANOMALY_DAY = { overMedian: 3, minUsd: 20 } as const

export type KpiTone = 'green' | 'amber' | 'red'

export function cacheHitTone(ratio: number): KpiTone {
  if (ratio >= 0.5) return 'green'
  return ratio < 0.25 ? 'red' : 'amber'
}

export function modelFitTone(frontierShare: number): KpiTone {
  if (frontierShare <= 0.5) return 'green'
  return frontierShare > 0.8 ? 'red' : 'amber'
}

export function anomalyTone(share: number): KpiTone {
  if (share < 0.02) return 'green'
  return share > 0.07 ? 'red' : 'amber'
}

export interface UsdRange {
  low: number
  high: number
}

export function rangeFromHigh(high: number): UsdRange {
  return { low: high * RANGE_LOW_FACTOR, high }
}
