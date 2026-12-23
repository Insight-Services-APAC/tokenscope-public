import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { PRACTICE_TOOLS, PRACTICE_TREND_WEEKS } from '../../shared/finops/practice'
import { shiftUtcDay, utcWeekStart, type ServerClock } from '../../shared/reports/clock'
import { capabilityOf } from '../../shared/usage/provider-capabilities'
import { copilotInputCorrectFrom } from '../usage/copilot-fresh-input'
import { fetchCatalog } from '../usage/insights'
import { habitUseOfPeople, peopleUsingTools } from '../usage/spend'
import { addPerson, emptyPoint, readPracticePoint, regionOf, type PracticePoint } from './practice-measures'
import { leverWindow } from './snapshot'

type Db = PostgresJsDatabase<typeof schema>

const PEOPLE_PER_READ = 1000
// why(provider): the Copilot client sends again for up to seven days what it could not deliver, so a week's figures are worked out once more when that time has passed.
export const LATE_USAGE_DAYS = 8

// why(invariant): the trend's points are Sundays, each the 28 days ending on it, so the week still running is never drawn.
export function trendSundays(today: string): string[] {
  const last = shiftUtcDay(utcWeekStart(today), -1)
  return Array.from({ length: PRACTICE_TREND_WEEKS }, (_, i) => shiftUtcDay(last, -7 * (PRACTICE_TREND_WEEKS - 1 - i)))
}

export const neededDays = (clock: ServerClock): string[] => [...new Set([clock.settledThrough, ...trendSundays(clock.today)])].sort()

export interface StoredPracticeDay {
  day: string
  computedDay: string
  point: PracticePoint | null
}

export async function storedPracticeDays(db: Db): Promise<StoredPracticeDay[]> {
  const rows = await db.execute<{ day: string; computed_day: string; body: unknown }>(sql`
    SELECT day::text AS day, (computed_at AT TIME ZONE 'UTC')::date::text AS computed_day, body
      FROM finops_practice_day ORDER BY day`)
  return [...rows].map((r) => ({ day: r.day, computedDay: r.computed_day, point: readPracticePoint(r.body) }))
}

export function daysDue(clock: ServerClock, stored: readonly StoredPracticeDay[], correctFrom: string | null): string[] {
  const usable = new Map(stored.filter((s) => s.point).map((s) => [s.day, s]))
  return neededDays(clock)
    .filter((day) => correctFrom !== null && leverWindow(day).firstDay >= correctFrom)
    .filter((day) => {
      const row = usable.get(day)
      const lateBy = shiftUtcDay(day, LATE_USAGE_DAYS)
      return !row || (row.computedDay < lateBy && clock.today >= lateBy)
    })
    .reverse()
}

export async function computePracticeDay(db: Db, day: string, deadlineMs: number): Promise<PracticePoint | null> {
  const window = leverWindow(day)
  const catalog = await fetchCatalog(db)
  const point = emptyPoint()
  let after = '00000000-0000-0000-0000-000000000000'
  for (;;) {
    if (Date.now() >= deadlineMs) return null
    // why(invariant): people who have since left are kept, because they were active in the window; a provisional stand-in never enters FinOps totals.
    const people = [
      ...(await db.execute<{ id: string; region_id: string | null }>(sql`
        SELECT id::text AS id, region_id::text AS region_id FROM teammate
         WHERE NOT provisional AND id > ${after}::uuid ORDER BY id LIMIT ${PEOPLE_PER_READ}`)),
    ]
    if (!people.length) break
    const use = await habitUseOfPeople(db, people.map((p) => p.id), window)
    for (const p of people) {
      const own = use.get(p.id)
      if (own) addPerson(point, p.region_id, own, catalog)
    }
    after = people[people.length - 1]!.id
  }
  const tools = new Map(PRACTICE_TOOLS.map((tool) => [tool as string, capabilityOf(tool).tools]))
  for (const r of await peopleUsingTools(db, tools, { from: window.firstDay, to: day })) {
    const tool = PRACTICE_TOOLS.find((t) => t === r.key)
    if (tool) regionOf(point, r.regionId).tools[tool].anyUse = r.people
  }
  return point
}

export interface PracticeRunResult {
  practiceDaysComputed: number
  practiceDaysDue: number
  practiceDaysFailed: number
}

export async function runPracticeDays(
  db: Db,
  clock: ServerClock,
  deadlineMs: number,
  compute: typeof computePracticeDay = computePracticeDay,
): Promise<PracticeRunResult> {
  const due = daysDue(clock, await storedPracticeDays(db), await copilotInputCorrectFrom(db))
  let computed = 0
  let failed = 0
  for (const day of due) {
    if (Date.now() >= deadlineMs) break
    try {
      const point = await compute(db, day, deadlineMs)
      if (!point) break
      await db.execute(sql`
        INSERT INTO finops_practice_day (day, computed_at, body) VALUES (${day}::date, now(), ${JSON.stringify(point)}::jsonb)
        ON CONFLICT (day) DO UPDATE SET computed_at = now(), body = EXCLUDED.body`)
      computed += 1
    } catch (err) {
      failed += 1
      console.error('[finops-levers] practice day failed', { day, error: err instanceof Error ? err.message : String(err) })
    }
  }
  // why(invariant): older days go only once the last settled day is stored, so the page always has a day to show.
  await db.execute(sql`
    DELETE FROM finops_practice_day
     WHERE day <> ALL (${sql.param(neededDays(clock))}::text[]::date[])
       AND EXISTS (SELECT 1 FROM finops_practice_day WHERE day = ${clock.settledThrough}::date)`)
  return { practiceDaysComputed: computed, practiceDaysDue: due.length - computed, practiceDaysFailed: failed }
}
