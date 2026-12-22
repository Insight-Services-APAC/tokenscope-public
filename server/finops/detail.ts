import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import {
  DOLLAR_LEVERS,
  FINOPS_MIN_GROUP,
  LEVER_NAMES,
  PROJECT_LEVER_COLUMNS,
  rangeFromHigh,
  type DollarLever,
  type PracticeLever,
  type ProjectLeverColumn,
  type UsdRange,
} from '../../shared/finops/levers'
import type {
  PersonFinding,
  PersonOpportunitiesBody,
  ProjectMemberRow,
  ProjectOpportunitiesBody,
} from '../../shared/finops/opportunities'
import type { ServerClock } from '../../shared/reports/clock'
import { campaignsOverProject } from './campaign-links'
import { finopsClock, latestLeverDay, namedPeopleOn } from './opportunities'
import { leverWindow, pendingPersonIds, PROJECT_SPEND_ROW } from './snapshot'

type Db = PostgresJsDatabase<typeof schema>

interface MemberLeverRow extends Record<string, unknown> {
  teammate_id: string
  name: string
  spend_usd: string
  r1_high_usd: string
  r2_high_usd: string
  r3_high_usd: string
  r4_high_usd: string
  r5_high_usd: string
  r9_high_usd: string
  combined_high_usd: string
}

const high = (r: MemberLeverRow, lever: DollarLever) =>
  Number(r[`${lever.toLowerCase()}_high_usd` as keyof MemberLeverRow] ?? 0)

// why(invariant): R2 prices cache-write rows and R3 prices input rows, which never overlap, so the R2/R3 column may add the two; no other levers are ever added together.
export function memberColumns(r: MemberLeverRow): Record<ProjectLeverColumn, UsdRange> {
  const out = {} as Record<ProjectLeverColumn, UsdRange>
  for (const col of PROJECT_LEVER_COLUMNS) {
    out[col.key] = rangeFromHigh(
      col.levers.reduce((a: number, l: DollarLever) => a + high(r, l), 0),
    )
  }
  return out
}

export interface ProjectMeta extends Record<string, unknown> {
  id: string
  code: string
  name: string
  unit_name: string | null
}

export async function projectMeta(db: Db, projectId: string): Promise<ProjectMeta | null> {
  const [row] = [
    ...(await db.execute<ProjectMeta>(sql`
      SELECT p.id::text AS id, p.code, p.display_name AS name, ou.display_name AS unit_name
        FROM project p LEFT JOIN org_unit ou ON ou.id = p.cost_owning_unit_id
       WHERE p.id = ${projectId}::uuid
    `)),
  ]
  return row ?? null
}

// why(invariant): someone pending on the shown day who spent on the project in the window is missing from its figures, so the page counts them rather than reading as complete; their project spend is read by the rule the project figures use.
async function projectPeoplePending(db: Db, leverDay: string, projectId: string): Promise<number> {
  const { firstDay } = leverWindow(leverDay)
  const [row] = await db.execute<{ n: number }>(sql`
    SELECT count(*)::int AS n
      FROM (${pendingPersonIds(sql`${leverDay}::date`)}) p
     WHERE EXISTS (SELECT 1 FROM usage_rollup_daily u
                    WHERE u.teammate_id = p.id AND u.project_id = ${projectId}::uuid
                      AND u.day BETWEEN ${firstDay}::date AND ${leverDay}::date
                      AND ${PROJECT_SPEND_ROW}
                    GROUP BY u.tool, u.model
                   HAVING sum(u.cost_usd) > 0)
  `)
  return Number(row?.n ?? 0)
}

export async function projectOpportunities(
  db: Db,
  clock: ServerClock,
  meta: ProjectMeta,
): Promise<ProjectOpportunitiesBody> {
  const [namedPeople, leverDay] = await Promise.all([
    namedPeopleOn(db),
    latestLeverDay(db, clock.settledThrough),
  ])
  const rows = leverDay
    ? [
        ...(await db.execute<MemberLeverRow>(sql`
          SELECT f.teammate_id::text AS teammate_id, coalesce(nullif(trim(t.display_name), ''), t.email) AS name,
                 f.spend_usd::text AS spend_usd,
                 f.r1_high_usd::text AS r1_high_usd, f.r2_high_usd::text AS r2_high_usd, f.r3_high_usd::text AS r3_high_usd,
                 f.r4_high_usd::text AS r4_high_usd, f.r5_high_usd::text AS r5_high_usd, f.r9_high_usd::text AS r9_high_usd,
                 f.combined_high_usd::text AS combined_high_usd
            FROM finops_lever_day f JOIN teammate t ON t.id = f.teammate_id
           WHERE f.day = ${leverDay}::date AND f.project_id = ${meta.id}::uuid
        `)),
      ]
    : []
  const peoplePending = leverDay ? await projectPeoplePending(db, leverDay, meta.id) : 0
  const campaigns = await campaignsOverProject(db, meta.id, clock)
  const spendUsd = rows.reduce((a, r) => a + Number(r.spend_usd), 0)
  const project = {
    id: meta.id,
    code: meta.code,
    name: meta.name,
    unitName: meta.unit_name,
    members: rows.length,
    spendUsd,
  }
  const suppressed = !namedPeople && rows.length < FINOPS_MIN_GROUP
  if (suppressed) {
    return {
      clock: finopsClock(clock, leverDay),
      namedPeople,
      project: { ...project, spendUsd: 0 },
      peoplePending,
      suppressed,
      combined: null,
      totals: null,
      members: null,
      campaigns,
    }
  }
  const totals = {} as Record<ProjectLeverColumn, UsdRange>
  for (const col of PROJECT_LEVER_COLUMNS) {
    const sum = rows.reduce(
      (a, r) => a + col.levers.reduce((b: number, l: DollarLever) => b + high(r, l), 0),
      0,
    )
    totals[col.key] = rangeFromHigh(sum)
  }
  const members: ProjectMemberRow[] | null = namedPeople
    ? rows
        .map((r) => ({
          teammateId: r.teammate_id,
          name: r.name,
          spendUsd: Number(r.spend_usd),
          levers: memberColumns(r),
          combinedHigh: Number(r.combined_high_usd),
        }))
        .sort((a, b) => b.combinedHigh - a.combinedHigh || a.name.localeCompare(b.name))
        .map(({ combinedHigh: _c, ...m }) => m)
    : null
  return {
    clock: finopsClock(clock, leverDay),
    namedPeople,
    project,
    peoplePending,
    suppressed,
    combined: rangeFromHigh(rows.reduce((a, r) => a + Number(r.combined_high_usd), 0)),
    totals,
    members,
    campaigns,
  }
}

export interface PersonMeta extends Record<string, unknown> {
  id: string
  name: string
  email: string
  unit_name: string | null
}

export async function personMeta(db: Db, teammateId: string): Promise<PersonMeta | null> {
  const [row] = [
    ...(await db.execute<PersonMeta>(sql`
      SELECT t.id::text AS id, coalesce(nullif(trim(t.display_name), ''), t.email) AS name, t.email, c.cost_owning_unit_name AS unit_name
        FROM teammate t LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id
       WHERE t.id = ${teammateId}::uuid AND NOT t.provisional
    `)),
  ]
  return row ?? null
}

export async function personOpportunities(
  db: Db,
  clock: ServerClock,
  meta: PersonMeta,
): Promise<PersonOpportunitiesBody> {
  const leverDay = await latestLeverDay(db, clock.settledThrough)
  const [row] = leverDay
    ? [
        ...(await db.execute<
          MemberLeverRow & {
            practice_levers: string[] | null
            findings: PersonFinding[] | null
            pending: boolean
          }
        >(sql`
          SELECT f.teammate_id::text AS teammate_id, '' AS name, f.spend_usd::text AS spend_usd,
                 f.r1_high_usd::text AS r1_high_usd, f.r2_high_usd::text AS r2_high_usd, f.r3_high_usd::text AS r3_high_usd,
                 f.r4_high_usd::text AS r4_high_usd, f.r5_high_usd::text AS r5_high_usd, f.r9_high_usd::text AS r9_high_usd,
                 f.combined_high_usd::text AS combined_high_usd, f.practice_levers, f.findings,
                 EXISTS (SELECT 1 FROM (${pendingPersonIds(sql`r.day`)}) p WHERE p.id = ${meta.id}::uuid) AS pending
            FROM finops_lever_run r
            LEFT JOIN finops_lever_day f
              ON f.day = r.day AND f.teammate_id = ${meta.id}::uuid AND f.project_id IS NULL
           WHERE r.day = ${leverDay}::date
        `)),
      ]
    : []

  return {
    clock: finopsClock(clock, leverDay),
    person: { teammateId: meta.id, name: meta.name, unitName: meta.unit_name },
    workedOut: leverDay !== null && row?.pending !== true,
    spendUsd: row ? Number(row.spend_usd) : 0,
    combined: rangeFromHigh(row ? Number(row.combined_high_usd) : 0),
    levers: DOLLAR_LEVERS.map((lever) => ({
      lever,
      name: LEVER_NAMES[lever],
      range: rangeFromHigh(row ? high(row, lever) : 0),
    })),
    practiceLevers: (row?.practice_levers ?? []) as PracticeLever[],
    findings: row?.findings ?? [],
  }
}
