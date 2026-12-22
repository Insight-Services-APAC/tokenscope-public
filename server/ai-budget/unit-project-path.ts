// why(rbac): both reads take one unit id the caller has already clamped to the viewer's units (withUnitScope), and write it into the SQL; projects are the unit's own (cost_owning_unit_id), usage is the unit's rollup rows (ccRollupFrom and ccRollupClamp), the same rows the head states, and the path's untagged work is of people placed in that unit (placedInUnit).
// why(perf): the ending panel is two statements and the path chart one, all aggregated in the database from the daily rollup and the resolved answer (usage_effective).
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { shiftUtcDay, type ServerClock } from '../../shared/reports/clock'
import {
  ENDING_DAYS,
  ENDING_MONTHS,
  PATH_GROUPS,
  PATH_MONTHS,
  monthPercents,
  pathSentence,
  type EndingProject,
  type PathGroup,
  type PathMonth,
  type UnitEnding,
  type UnitProjectPath,
} from '../../shared/ai-budget/unit-project-path'
import { ccRollupClamp, ccRollupFrom } from '../reporting/cost-centres'
import { addMonths } from './forecast-loader'
import { rollupLive } from '../usage/m365-lane'
import { placedInUnit, unitPeopleNoProject } from './usage-lane'
import { projectLastDaySql } from '../projects/end-date'

type Tx = PostgresJsDatabase<Record<string, unknown>>

const round2 = (n: number): number => Math.round(n * 100) / 100

export function trailingMonths(clock: ServerClock, n: number): string[] {
  const cur = clock.today.slice(0, 7)
  return Array.from({ length: n }, (_, i) => addMonths(cur, i - n))
}

// why(invariant): settled whole months only: counting back from the month of the first unsettled day, so early in a month the month just ended is left out until its last day settles
export function settledMonths(clock: ServerClock, n: number): string[] {
  const open = shiftUtcDay(clock.settledThrough, 1).slice(0, 7)
  return Array.from({ length: n }, (_, i) => addMonths(open, i - n))
}

export interface EndingUsageRow {
  projectId: string
  name: string
  endsOn: string
  teammateId: string | null
  usd: number
}
export interface EndingFollowRow {
  projectId: string
  teammateId: string
  followId: string
  followName: string
}

// why(invariant): "follows" means the person, who used the ending project in the window, has an effective placement (their default or an accepted assignment, usage_effective) on the day after the end that includes another project of the same unit still running that day; nothing is guessed from history.
export function foldEnding(usage: readonly EndingUsageRow[], follows: readonly EndingFollowRow[]): { projects: EndingProject[]; totalMonthlyUsd: number; totalPeople: number } {
  const byProject = new Map<string, { name: string; endsOn: string; usd: number; people: Set<string> }>()
  for (const r of usage) {
    const p = byProject.get(r.projectId) ?? { name: r.name, endsOn: r.endsOn, usd: 0, people: new Set<string>() }
    p.usd += r.usd
    if (r.teammateId && r.usd > 0) p.people.add(r.teammateId)
    byProject.set(r.projectId, p)
  }
  const everyone = new Set<string>()
  const projects: EndingProject[] = [...byProject.entries()].map(([projectId, p]) => {
    p.people.forEach((t) => everyone.add(t))
    const mine = follows.filter((f) => f.projectId === projectId && p.people.has(f.teammateId))
    const people = new Set(mine.map((f) => f.teammateId))
    const byFollow = new Map<string, { name: string; people: Set<string> }>()
    for (const f of mine) {
      const e = byFollow.get(f.followId) ?? { name: f.followName, people: new Set<string>() }
      e.people.add(f.teammateId)
      byFollow.set(f.followId, e)
    }
    const ranked = [...byFollow.values()].sort((a, b) => b.people.size - a.people.size || a.name.localeCompare(b.name, 'en'))
    return {
      projectId,
      name: p.name,
      endsOn: p.endsOn,
      usageMonthlyUsd: round2(p.usd / ENDING_MONTHS),
      people: p.people.size,
      followPeople: people.size,
      followName: ranked[0]?.name ?? null,
      followNamePeople: ranked[0]?.people.size ?? 0,
      followOthers: Math.max(0, ranked.length - 1),
    }
  })
  projects.sort((a, b) => a.endsOn.localeCompare(b.endsOn) || a.name.localeCompare(b.name, 'en'))
  return { projects, totalMonthlyUsd: round2(projects.reduce((a, p) => a + p.usageMonthlyUsd, 0)), totalPeople: everyone.size }
}

export async function loadUnitEnding(tx: Tx, args: { unitId: string; clock: ServerClock }): Promise<UnitEnding> {
  const { unitId, clock } = args
  const to = shiftUtcDay(clock.today, ENDING_DAYS)
  const months = settledMonths(clock, ENDING_MONTHS)
  const winFrom = `${months[0]}-01`
  const winTo = `${addMonths(months[months.length - 1]!, 1)}-01`
  const ending = sql`SELECT p.id, p.display_name, ${projectLastDaySql(sql`p.end_date`)} AS ends_on
      FROM project p
     WHERE p.cost_owning_unit_id = ${unitId}::uuid AND p.end_date IS NOT NULL
       AND ${projectLastDaySql(sql`p.end_date`)} BETWEEN ${clock.today}::date AND ${to}::date`
  const [usage, follows] = await Promise.all([
    tx.execute<{ project_id: string; name: string; ends_on: string; teammate_id: string | null; usd: string }>(sql`
      WITH ending AS (${ending})
      SELECT e.id::text AS project_id, e.display_name AS name, to_char(e.ends_on, 'YYYY-MM-DD') AS ends_on,
             u.teammate_id::text AS teammate_id, COALESCE(SUM(u.cost_usd), 0)::text AS usd
        FROM ending e
        LEFT JOIN ${ccRollupFrom(unitId)} ON u.project_id = e.id
             AND ${ccRollupClamp(unitId)} AND u.day >= ${winFrom}::date AND u.day < ${winTo}::date
       GROUP BY e.id, e.display_name, e.ends_on, u.teammate_id`),
    tx.execute<{ project_id: string; teammate_id: string; follow_id: string; follow_name: string }>(sql`
      WITH ending AS (${ending}),
      people AS (
        SELECT DISTINCT e.id AS project_id, e.ends_on, u.teammate_id
          FROM ending e
          JOIN ${ccRollupFrom(unitId)} ON u.project_id = e.id
               AND ${ccRollupClamp(unitId)} AND u.day >= ${winFrom}::date AND u.day < ${winTo}::date
         WHERE u.teammate_id IS NOT NULL AND u.cost_usd > 0
      )
      SELECT DISTINCT pe.project_id::text AS project_id, pe.teammate_id::text AS teammate_id, q.id::text AS follow_id, q.display_name AS follow_name
        FROM people pe
        JOIN usage_effective ef ON ef.teammate_id = pe.teammate_id AND ef.period @> (pe.ends_on + 1)
        CROSS JOIN LATERAL jsonb_array_elements(ef.shares) s
        JOIN project q ON q.id = (s->>'p')::uuid
         AND q.id <> pe.project_id AND q.cost_owning_unit_id = ${unitId}::uuid
         AND (q.end_date IS NULL OR ${projectLastDaySql(sql`q.end_date`)} > pe.ends_on)`),
  ])
  const folded = foldEnding(
    [...usage].map((r) => ({ projectId: r.project_id, name: r.name, endsOn: r.ends_on, teammateId: r.teammate_id, usd: Number(r.usd) })),
    [...follows].map((r) => ({ projectId: r.project_id, teammateId: r.teammate_id, followId: r.follow_id, followName: r.follow_name })),
  )
  return { unitId, today: clock.today, from: clock.today, to, months, ...folded }
}

// why(invariant): the rollup's basis maps to four groups: no project when the row has no project (any basis, including the person's own "not on a project" and "not broken down yet"); tagged for own-tag (a person's tag, the repo's project or the session's project, which the rollup does not tell apart); default for own-default and assigned; earlier for before-basis rows that have a project, written before the way was recorded.
export const PATH_GROUP_SQL = sql`CASE WHEN u.project_id IS NULL THEN 'none'
       WHEN u.basis = 'own-tag' THEN 'tagged'
       WHEN u.basis IN ('own-default', 'assigned') THEN 'default'
       ELSE 'earlier' END`

export function buildPathMonths(rows: readonly { month: string; group: PathGroup; usd: number }[], months: readonly string[], currentMonth: string): PathMonth[] {
  return months.map((month) => {
    const usd = { tagged: 0, default: 0, earlier: 0, none: 0 } as Record<PathGroup, number>
    for (const r of rows) if (r.month === month) usd[r.group] += r.usd
    // why(invariant): shares and the "has any" test read the rollup's full precision; only the dollars drawn are rounded, so sub-cent usage is never reported as nothing
    const pct = monthPercents(usd)
    const anyNone = usd.none > 0
    const total = PATH_GROUPS.reduce((a, g) => a + usd[g], 0)
    const shown = { tagged: round2(usd.tagged), default: round2(usd.default), earlier: round2(usd.earlier), none: round2(usd.none) }
    return { month, partial: month === currentMonth, totalUsd: round2(total), usd: shown, pct, anyNone, mostlyRecorded: total > 0 && Math.round(usd.earlier * 2e6) < Math.round(total * 1e6) }
  })
}

export async function loadUnitProjectPath(tx: Tx, args: { unitId: string; clock: ServerClock }): Promise<UnitProjectPath> {
  const { unitId, clock } = args
  const months = trailingMonths(clock, PATH_MONTHS - 1).concat(clock.today.slice(0, 7))
  const from = `${months[0]}-01`
  const to = shiftUtcDay(clock.settledThrough, 1)
  // why(invariant): no project also counts the untagged work of the unit's people, which no Business Unit's usage holds until it is tagged, on the basis of the opening's no-project line, so the chart can show the usage that landed nowhere
  // why(invariant): both arms in one statement, so each month's shares describe one state of the rollup; two statements under READ COMMITTED could each see a different side of a rebuild and count a dollar twice or not at all.
  const rows = await tx.execute<{ month: string; grp: PathGroup; usd: string }>(sql`
    SELECT to_char(u.day, 'YYYY-MM') AS month, ${PATH_GROUP_SQL} AS grp, COALESCE(SUM(u.cost_usd), 0)::text AS usd
      FROM ${ccRollupFrom(unitId)}
     WHERE ${ccRollupClamp(unitId)} AND u.day >= ${from}::date AND u.day < ${to}::date
     GROUP BY 1, 2
    UNION ALL
    SELECT to_char(r.day, 'YYYY-MM') AS month, 'none' AS grp, COALESCE(SUM(r.cost_usd), 0)::text AS usd
      FROM ${rollupLive} r ${placedInUnit(unitId)}
     WHERE r.day >= ${from}::date AND r.day < ${to}::date AND ${unitPeopleNoProject}
     GROUP BY 1`)
  const all = [...rows].map((r) => ({ month: r.month, group: r.grp, usd: Number(r.usd) }))
  const built = buildPathMonths(all, months, clock.today.slice(0, 7))
  return { unitId, today: clock.today, settledThrough: clock.settledThrough, months: built, sentence: pathSentence(built) }
}
