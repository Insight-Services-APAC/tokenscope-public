import { PRACTICE_SOURCES, PRACTICE_SOURCE_NAMES, type PracticeSource } from '../usage/provider-family'
import type { FinopsScope } from './opportunities'
import type { PracticeLever } from './levers'

export const PRACTICE_TOOLS = PRACTICE_SOURCES
export type PracticeTool = PracticeSource
export const PRACTICE_TOOL_NAMES = PRACTICE_SOURCE_NAMES

export const PRACTICE_HABITS = [
  'model-routing',
  'subagent-model',
  'context-full',
  'cache-churn',
  'cache-reuse',
  'output-heavy',
  'tool-surface',
  'long-tasks',
] as const
export type PracticeHabit = (typeof PRACTICE_HABITS)[number]

export const PRACTICE_TREND_WEEKS = 13
// why(invariant): a share of fewer people than this moves by 20 points or more when one person changes, so none is shown.
export const PRACTICE_MIN_JUDGED = 5

export interface HabitDefinition {
  lever: PracticeLever
  name: string
  detail: string
  enoughUse: string
}

export const HABIT_DEFINITIONS: Readonly<Record<PracticeHabit, HabitDefinition>> = {
  'model-routing': {
    lever: 'R1',
    name: 'More than 80% of spend is on frontier models',
    detail: 'Routine work often runs as well on a cheaper model.',
    enoughUse: 'at least $50 of spend in the tool, all of it with a price, and half of it on models TokenScope can place in a tier',
  },
  'subagent-model': {
    lever: 'R9',
    name: 'Most subagent spend is on frontier models',
    detail: 'Subagents mostly search and read, which a cheaper model does well.',
    enoughUse: 'at least $20 of subagent spend on models TokenScope can place in a tier, and no usage in the tool without a price',
  },
  'context-full': {
    lever: 'R2',
    name: 'Context window over 60% full on average, and 90% at its peak',
    detail: 'A full window is read again on every request. Compacting or clearing sooner costs less.',
    enoughUse: 'at least 20 readings of the context window',
  },
  'cache-churn': {
    lever: 'R2',
    name: 'More than 1.5 times as much written to cache as read from it',
    detail: 'Often a sign of unrelated tasks sharing one session.',
    enoughUse: 'at least 2 million cache tokens',
  },
  'cache-reuse': {
    lever: 'R3',
    name: 'Under 25% of prompt tokens read from cache',
    detail: 'Context sent again at full price. Staying in one session per task keeps it cached.',
    enoughUse: 'at least 2 million prompt tokens, what was written to cache left out of the count and the share',
  },
  'output-heavy': {
    lever: 'R5',
    name: '35% or more of conversation spend is on output',
    detail: 'High effort left on for routine work is one common reason. Writing a lot of code is another.',
    enoughUse: 'at least $50 of spend in their own conversations, and no usage in the tool without a price',
  },
  'tool-surface': {
    lever: 'R7',
    name: 'Six or more MCP servers, or 30 or more tools, loaded on average',
    detail: 'Every loaded tool is described to the model on each request.',
    enoughUse: 'at least 20 readings of the tools loaded',
  },
  'long-tasks': {
    lever: 'R8',
    name: 'Tasks average 8 or more turns',
    detail: 'Often a sign of a large change with no plan step.',
    enoughUse: 'at least 20 tasks with a turn count',
  },
}

export const CACHE_HIT_RATE = {
  name: 'Cache hit rate',
  detail: 'Of all prompt tokens, cache writes included, read from cache. Higher is better.',
} as const

export interface PracticeChange {
  by: number
  sinceWeek: string
}

export interface PracticeTrend {
  value: number | null
  points: (number | null)[]
  change: PracticeChange | null
}

// why(invariant): an amount that leaves out usage with no price is a floor: said as "at least", null when nothing is priced, and never compared over time.
export type PracticeCost = PracticeTrend & { lowerBound: boolean }

export type ShareState = 'ok' | 'too-few' | 'nobody'

export type PracticeCell =
  | ({ kind: 'share'; state: ShareState; showing: number | null; judged: number; active: number; source: string } & PracticeTrend)
  | ({ kind: 'rate'; source: string; tooFew: boolean } & PracticeTrend)
  | { kind: 'missing'; text: string }

export interface PracticeToolColumn {
  tool: PracticeTool
  name: string
  active: number
  anyUse: number
  firstDay: string | null
}

export interface PracticeRow {
  key: PracticeHabit | 'cache-hit-rate'
  name: string
  detail: string
  enoughUse: string | null
  cells: Record<PracticeTool, PracticeCell>
}

export interface PracticeBody {
  clock: { today: string; settledThrough: string; day: string | null; windowStart: string | null }
  scope: FinopsScope
  weeks: string[]
  weeksPending: number
  activeDevelopers: number
  costPerDevDay: PracticeCost
  frontierShare: PracticeTrend
  tools: PracticeToolColumn[]
  rows: PracticeRow[]
}
