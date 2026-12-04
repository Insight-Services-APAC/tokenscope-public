export const TRIAL_DAYS = 14

export const TRIAL_MIN_RELATIVE_MOVE = 0.1

export const TRIAL_MAX_DAYS = 28

export type TrialUnit = 'share' | 'count'
export type TrialVerdict = 'working' | 'not-moved' | 'worse'

export interface TrialMeasure {
  label: string
  unit: TrialUnit
  better: 'down' | 'up'
  before: number
  after: number
}

export interface InsightTrial {
  finding_id: string
  title: string
  started_on: string
  settled_days: number
  ready: boolean
  measure: TrialMeasure | null
  verdict: TrialVerdict | null
  saved_usd: string | null
}

export const TRIAL_TITLES: Record<string, string> = {
  'frontier-overreliance': 'lighter models for routine work',
  'model-concentration': 'the right model for each task',
  'cache-hit-starvation': 'reusing context from cache',
  'cache-write-churn': 'clearing context between unrelated tasks',
  'context-saturation': 'compacting before the context fills',
  'aux-overhead': 'trimming background work',
  'tool-surface-bloat': 'fewer tools per session',
  'turn-churn': 'tighter prompts',
  'thinking-on-routine-work': 'less thinking on routine work',
  'subagents-on-frontier': 'lighter models for subagents',
}

export function trialTitle(findingId: string): string {
  return TRIAL_TITLES[findingId] ?? findingId
}

export function addUtcDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)
}

export function settledDaysSince(startedOn: string, settledThrough: string): number {
  const days = Math.round((Date.parse(`${settledThrough}T00:00:00Z`) - Date.parse(`${startedOn}T00:00:00Z`)) / 86_400_000) + 1
  return Math.max(0, days)
}

// why(invariant): a share must move two whole shown points and a count a tenth of its earlier value, in the habit's own direction, before the card calls it working; smaller moves are noise.
export function trialVerdict(m: Pick<TrialMeasure, 'unit' | 'better' | 'before' | 'after'>): TrialVerdict {
  const signed = m.better === 'down' ? m.before - m.after : m.after - m.before
  const moved = m.unit === 'share'
    ? Math.abs(Math.round(m.after * 100) - Math.round(m.before * 100)) >= 2
    : m.before > 0 && Math.abs(m.after - m.before) / m.before >= TRIAL_MIN_RELATIVE_MOVE
  if (!moved) return 'not-moved'
  return signed > 0 ? 'working' : 'worse'
}
