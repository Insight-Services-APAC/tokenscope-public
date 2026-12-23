import {
  CACHE_HIT_RATE,
  HABIT_DEFINITIONS,
  PRACTICE_HABITS,
  PRACTICE_TOOL_NAMES,
  type PracticeBody,
  type PracticeCell,
  type PracticeHabit,
  type PracticeRow,
  type PracticeTool,
  type PracticeTrend,
} from '../../../shared/finops/practice'
import { PRACTICE_DATA } from '../../../shared/usage/provider-capabilities'

export const REGION = { id: '9a1e0000-0000-4000-8000-000000000001', name: 'North' }

export const WEEKS = [
  '2026-09-27', '2026-10-04', '2026-10-11', '2026-10-18', '2026-10-25', '2026-11-01', '2026-11-08',
  '2026-11-15', '2026-11-22', '2026-11-29', '2026-12-06', '2026-12-13', '2026-12-20',
]

export const NO_POINTS: (number | null)[] = WEEKS.map(() => null)

export function straight(from: number, to: number): number[] {
  return WEEKS.map((_, i) => from + ((to - from) * i) / (WEEKS.length - 1))
}

export function trend(from: number, to: number): PracticeTrend {
  return { value: to, points: straight(from, to), change: { by: to - from, sinceWeek: WEEKS[0]! } }
}

export type ShareCell = Extract<PracticeCell, { kind: 'share' }>

export function shareCell(over: Partial<ShareCell> = {}): ShareCell {
  return { kind: 'share', state: 'ok', showing: 96, judged: 210, active: 282, source: 'Claude Code request telemetry', ...trend(0.53, 0.46), ...over }
}

export const TOO_FEW = shareCell({ state: 'too-few', showing: null, judged: 3, active: 12, value: null, points: NO_POINTS, change: null })
export const NOBODY = shareCell({ state: 'nobody', showing: 0, judged: 0, active: 7, value: null, points: NO_POINTS, change: null })

const LATE_START = [...NO_POINTS.slice(0, 9), 0.4, 0.38, 0.35, 0.31]
const WITH_A_GAP = straight(0.3, 0.32).map((v, i) => (i === 5 ? null : v))

const CELLS: Partial<Record<PracticeHabit, Partial<Record<PracticeTool, PracticeCell>>>> = {
  'model-routing': {
    'claude-code': shareCell(),
    'copilot-interactive': TOO_FEW,
    codex: NOBODY,
  },
  'context-full': {
    'copilot-interactive': shareCell({ value: 0.32, points: WITH_A_GAP, change: { by: 0.02, sinceWeek: WEEKS[0]! }, source: 'Copilot CLI usage records' }),
  },
  'cache-reuse': {
    codex: shareCell({ value: 0.31, points: LATE_START, change: { by: -0.09, sinceWeek: WEEKS[9]! }, source: 'Codex telemetry' }),
  },
  'long-tasks': {
    'copilot-interactive': shareCell({ value: 0.37, points: NO_POINTS, change: null, source: 'Copilot CLI usage records' }),
  },
}

function habitCell(habit: PracticeHabit, tool: PracticeTool): PracticeCell {
  const data = PRACTICE_DATA[tool][habit]
  if ('missing' in data) return { kind: 'missing', text: data.missing }
  return CELLS[habit]?.[tool] ?? shareCell({ source: data.source })
}

function habitRow(habit: PracticeHabit): PracticeRow {
  const { name, detail, enoughUse } = HABIT_DEFINITIONS[habit]
  return {
    key: habit,
    name,
    detail,
    enoughUse,
    cells: {
      'claude-code': habitCell(habit, 'claude-code'),
      'copilot-interactive': habitCell(habit, 'copilot-interactive'),
      codex: habitCell(habit, 'codex'),
    },
  }
}

const HIT_RATE_ROW: PracticeRow = {
  key: 'cache-hit-rate',
  name: CACHE_HIT_RATE.name,
  detail: CACHE_HIT_RATE.detail,
  enoughUse: null,
  cells: {
    'claude-code': { kind: 'rate', tooFew: false, source: PRACTICE_DATA['claude-code']['cache-hit-rate'].source, ...trend(0.55, 0.61) },
    'copilot-interactive': { kind: 'rate', tooFew: false, source: PRACTICE_DATA['copilot-interactive']['cache-hit-rate'].source, ...trend(0.5, 0.44) },
    codex: { kind: 'rate', tooFew: false, source: PRACTICE_DATA.codex['cache-hit-rate'].source, value: null, points: NO_POINTS, change: null },
  },
}

export function practiceBody(over: Partial<PracticeBody> = {}): PracticeBody {
  return {
    clock: { today: '2026-12-23', settledThrough: '2026-12-22', day: '2026-12-22', windowStart: '2026-11-25' },
    scope: { regionId: null, regions: [REGION] },
    weeks: WEEKS,
    weeksPending: 0,
    activeDevelopers: 286,
    costPerDevDay: { ...trend(12.3, 11.2), lowerBound: false },
    frontierShare: trend(0.7, 0.63),
    tools: [
      { tool: 'claude-code', name: PRACTICE_TOOL_NAMES['claude-code'], active: 61, anyUse: 142, firstDay: null },
      { tool: 'copilot-interactive', name: PRACTICE_TOOL_NAMES['copilot-interactive'], active: 12, anyUse: 9, firstDay: null },
      { tool: 'codex', name: PRACTICE_TOOL_NAMES.codex, active: 7, anyUse: 20, firstDay: '2026-12-17' },
    ],
    rows: [...PRACTICE_HABITS.map(habitRow), HIT_RATE_ROW],
    ...over,
  }
}
