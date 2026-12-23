import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import {
  CACHE_HIT_RATE,
  HABIT_DEFINITIONS,
  PRACTICE_HABITS,
  PRACTICE_MIN_JUDGED,
  PRACTICE_TOOLS,
  PRACTICE_TOOL_NAMES,
  type PracticeBody,
  type PracticeCell,
  type PracticeHabit,
  type PracticeRow,
  type PracticeTool,
  type PracticeTrend,
} from '../../shared/finops/practice'
import { codexLowerBoundUsd } from '../../shared/usage/openai-surface'
import { shiftUtcDay, type ServerClock } from '../../shared/reports/clock'
import { PRACTICE_DATA } from '../../shared/usage/provider-capabilities'
import { earliest, emptyRegion, sumRegions, type PracticePoint, type RegionPoint } from './practice-measures'
import { storedPracticeDays, trendSundays } from './practice-store'
import { leverWindow } from './snapshot'

type Db = PostgresJsDatabase<typeof schema>

const SETTLING_DAYS = 6

export interface PracticeWeek {
  week: string
  region: RegionPoint | null
}

const ratio = (part: number, whole: number) => (whole > 0 ? part / whole : null)

// why(invariant): a week is drawn only when the signal was already there in the first days of its 28, or a tool's first month would read as a habit growing while its window fills. Seven days are allowed, because a tool used only on some weekdays is not seen on the first.
export const fullWindow = (first: string | null, week: string): boolean =>
  first !== null && first <= shiftUtcDay(leverWindow(week).firstDay, SETTLING_DAYS)

export function trendOf(
  value: number | null,
  weeks: readonly PracticeWeek[],
  first: string | null,
  read: (r: RegionPoint) => number | null,
): PracticeTrend {
  const points = weeks.map((w) => (w.region && fullWindow(first, w.week) ? read(w.region) : null))
  const from = points.findIndex((p) => p !== null)
  const start = points[from]
  const change = from < points.length - 1 && start != null && value !== null ? { by: value - start, sinceWeek: weeks[from]!.week } : null
  return { value, points, change }
}

const shareOf = (tool: PracticeTool, habit: PracticeHabit) => (r: RegionPoint) => {
  const { judged, showing } = r.tools[tool].habits[habit]
  return judged >= PRACTICE_MIN_JUDGED ? showing / judged : null
}
const hitRateOf = (tool: PracticeTool) => (r: RegionPoint) =>
  r.tools[tool].promptPeople >= PRACTICE_MIN_JUDGED ? ratio(r.tools[tool].cacheReadTokens, r.tools[tool].promptTokens) : null

export function practiceBody(input: {
  clock: ServerClock
  regionId: string | null
  regions: { id: string; name: string }[]
  day: { day: string; point: PracticePoint } | null
  byWeek: ReadonlyMap<string, PracticePoint>
}): PracticeBody {
  const { clock, regionId, day } = input
  const weekDays = trendSundays(clock.today)
  const weeks: PracticeWeek[] = weekDays.map((week) => {
    const point = input.byWeek.get(week)
    return { week, region: point ? sumRegions(point, regionId) : null }
  })
  const now = day ? sumRegions(day.point, regionId) : emptyRegion()
  const known = [...weeks.flatMap((w) => w.region ?? []), now]
  const firstUse = (tool: PracticeTool) => earliest(known.map((r) => r.tools[tool].first))
  const firstAny = earliest(PRACTICE_TOOLS.map(firstUse))
  const windowStart = day ? leverWindow(day.day).firstDay : null

  const cell = (habit: PracticeHabit, tool: PracticeTool): PracticeCell => {
    const data = PRACTICE_DATA[tool][habit]
    if ('missing' in data) return { kind: 'missing', text: data.missing }
    const { judged, showing } = now.tools[tool].habits[habit]
    const read = shareOf(tool, habit)
    const state = judged === 0 ? 'nobody' : judged < PRACTICE_MIN_JUDGED ? 'too-few' : 'ok'
    return {
      kind: 'share',
      state,
      showing: state === 'too-few' ? null : showing,
      judged,
      active: now.tools[tool].active,
      source: data.source,
      ...trendOf(read(now), weeks, earliest(known.map((r) => r.tools[tool].habits[habit].first)), read),
    }
  }
  const perTool = (of: (tool: PracticeTool) => PracticeCell) =>
    Object.fromEntries(PRACTICE_TOOLS.map((tool) => [tool, of(tool)])) as Record<PracticeTool, PracticeCell>
  const rows: PracticeRow[] = PRACTICE_HABITS.map((habit) => {
    const { name, detail, enoughUse } = HABIT_DEFINITIONS[habit]
    return { key: habit, name, detail, enoughUse, cells: perTool((tool) => cell(habit, tool)) }
  })
  rows.push({
    key: 'cache-hit-rate',
    name: CACHE_HIT_RATE.name,
    detail: CACHE_HIT_RATE.detail,
    enoughUse: null,
    cells: perTool((tool) => ({
      kind: 'rate',
      tooFew: now.tools[tool].promptPeople > 0 && now.tools[tool].promptPeople < PRACTICE_MIN_JUDGED,
      source: PRACTICE_DATA[tool]['cache-hit-rate'].source,
      ...trendOf(hitRateOf(tool)(now), weeks, firstUse(tool), hitRateOf(tool)),
    })),
  })

  const costPerDay = (r: RegionPoint) => (r.unpricedPeople > 0 ? null : ratio(r.spendUsd, r.activeDays))
  const lowerBound = now.unpricedPeople > 0
  const cost = trendOf(costPerDay(now), weeks, firstAny, costPerDay)
  const frontier = (r: RegionPoint) => (r.classifiedPeople >= PRACTICE_MIN_JUDGED ? ratio(r.frontierUsd, r.classifiedUsd) : null)
  return {
    clock: { today: clock.today, settledThrough: clock.settledThrough, day: day?.day ?? null, windowStart },
    scope: { regionId, regions: input.regions },
    weeks: weekDays,
    weeksPending: weeks.filter((w) => w.region === null).length,
    activeDevelopers: now.people,
    costPerDevDay: { ...cost, value: lowerBound ? codexLowerBoundUsd(ratio(now.spendUsd, now.activeDays) ?? 0) || null : cost.value, lowerBound },
    frontierShare: trendOf(frontier(now), weeks, firstAny, frontier),
    tools: PRACTICE_TOOLS.map((tool) => {
      const first = firstUse(tool)
      return {
        tool,
        name: PRACTICE_TOOL_NAMES[tool],
        active: now.tools[tool].active,
        anyUse: Math.max(now.tools[tool].anyUse, now.tools[tool].active),
        firstDay: day && first && !fullWindow(first, day.day) ? first : null,
      }
    }),
    rows,
  }
}

export async function practice(db: Db, clock: ServerClock, regionId: string | null): Promise<PracticeBody> {
  const regions = await db.execute<{ id: string; name: string }>(sql`
    SELECT id::text AS id, coalesce(display_name, code) AS name FROM region ORDER BY 2`)
  const stored = (await storedPracticeDays(db)).flatMap((s) => (s.point && s.day <= clock.settledThrough ? [{ day: s.day, point: s.point }] : []))
  return practiceBody({
    clock,
    regionId,
    regions: [...regions],
    day: stored[stored.length - 1] ?? null,
    byWeek: new Map(stored.map((s) => [s.day, s.point])),
  })
}
