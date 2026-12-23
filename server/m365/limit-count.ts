import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { completeProjectSpend, projectTotalsBasis } from '../usage/complete-spend'
import { fetchProjectAllocations } from '../usage/consumption'

type Db = Pick<PostgresJsDatabase<Record<string, unknown>>, 'execute'>

export type M365LimitState = 'under' | 'over' | 'mixed' | 'none'

export interface M365LimitRead {
  readable: boolean
  partial: boolean
  policies: 'never' | 'ok' | 'denied' | 'failed'
  groups: 'none' | 'ok' | 'denied' | 'failed'
  readAt: string | null
}

type ReadRow = { policies: M365LimitRead['policies'] | null; groups: M365LimitRead['groups'] | null; read_at: string | null }

function readOf(r: ReadRow | undefined): M365LimitRead {
  const policies = r?.policies ?? 'never'
  const groups = r?.groups ?? 'none'
  return {
    readable: r?.read_at != null && policies !== 'denied',
    partial: groups === 'denied' || groups === 'failed',
    policies,
    groups,
    readAt: r?.read_at ?? null,
  }
}

const READ_COLUMNS = sql`pr.policies, pr.groups, to_char(pr.read_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS read_at`

export async function limitRead(db: Db): Promise<M365LimitRead> {
  const [r] = [...(await db.execute<ReadRow>(sql`SELECT ${READ_COLUMNS} FROM m365_policy_read pr WHERE pr.key = 'policy'`))]
  return readOf(r)
}

// why(invariant): the last day of the month Microsoft gave credits per person for; null means the per-person read has given nothing, so no figure built on it is known.
export const lastPeopleDaySql = (monthStart: string, lastDay: string): SQL => sql`(
  SELECT max(ud.day)::text FROM m365_user_day ud
   WHERE ud.state IN ('provisional', 'complete') AND ud.day >= ${monthStart}::date AND ud.day <= ${lastDay}::date)`

// why(invariant): the last day alone does not say the days before it came too, so a figure that runs to it carries this count beside it.
export const peopleDaysGivenSql = (monthStart: string, lastDay: string): SQL => sql`(
  SELECT count(*)::int FROM m365_user_day ud
   WHERE ud.state IN ('provisional', 'complete') AND ud.day >= ${monthStart}::date AND ud.day <= ${lastDay}::date)`

// why(perf): the policy read and the settled day are one statement, because the Microsoft page has a fixed statement budget.
async function limitReadAndAsOf(db: Db, monthStart: string, lastDay: string): Promise<{ read: M365LimitRead; asOf: string | null }> {
  const [r] = [
    ...(await db.execute<ReadRow & { as_of: string | null }>(sql`
      SELECT ${READ_COLUMNS}, ${lastPeopleDaySql(monthStart, lastDay)} AS as_of
        FROM (SELECT 1) one
        LEFT JOIN m365_policy_read pr ON pr.key = 'policy'`)),
  ]
  return { read: readOf(r), asOf: r?.as_of ?? null }
}

export async function limitAsOf(db: Db, monthStart: string, lastDay: string): Promise<string | null> {
  const [r] = [...(await db.execute<{ d: string | null }>(sql`SELECT ${lastPeopleDaySql(monthStart, lastDay)} AS d`))]
  return r?.d ?? null
}

export function personLimitsSql(monthStart: string, asOf: string, people: SQL | null): SQL {
  // why(perf): look people up by (teammate_id, day) key range, never a semi-join scan of the month; `people` must name each person once.
  const used = people
    ? sql`
      SELECT who.teammate_id, s.credits
        FROM ${people} AS who
        CROSS JOIN LATERAL (
          SELECT sum(pd.credits) AS credits FROM m365_person_day pd
           WHERE pd.teammate_id = who.teammate_id
             AND pd.day >= ${monthStart}::date AND pd.day <= ${asOf}::date
        ) s
       WHERE s.credits > 0`
    : sql`
      SELECT pd.teammate_id, sum(pd.credits) AS credits
        FROM m365_person_day pd
       WHERE pd.day >= ${monthStart}::date AND pd.day <= ${asOf}::date
       GROUP BY pd.teammate_id
      HAVING sum(pd.credits) > 0`
  return sql`
    WITH used_credits AS (${used}
    ),
    binding AS (
      SELECT p.id, p.kind, p.per_user_limit
        FROM m365_policy p
       WHERE p.per_user_limit IS NOT NULL
         AND lower(COALESCE(p.status, 'active')) NOT IN ('disabled', 'inactive')
         AND EXISTS (SELECT 1 FROM m365_policy_service s WHERE s.policy_id = p.id AND s.enabled)
    ),
    covering AS (
      SELECT u.teammate_id, b.id AS policy_id, b.per_user_limit
        FROM used_credits u
        JOIN binding b ON b.kind = 'all-users'
          OR EXISTS (SELECT 1 FROM m365_policy_member m WHERE m.policy_id = b.id AND m.teammate_id = u.teammate_id)
    ),
    used_services AS (
      SELECT DISTINCT f.teammate_id, svc.key AS service_id
        FROM m365_detail_fetch f
        JOIN used_credits u ON u.teammate_id = f.teammate_id
        CROSS JOIN LATERAL jsonb_each_text(COALESCE(f.services, '{}'::jsonb)) AS svc(key, value)
       WHERE f.day >= ${monthStart}::date AND f.day <= ${asOf}::date
         AND svc.value::numeric > 0
    ),
    per_person AS (
      SELECT u.teammate_id, u.credits,
             min(c.per_user_limit) AS lowest,
             count(DISTINCT c.per_user_limit) AS limits
        FROM used_credits u
        LEFT JOIN covering c ON c.teammate_id = u.teammate_id
       GROUP BY u.teammate_id, u.credits
    ),
    -- why(perf): one grouped join, not a per-person subquery over a materialised CTE (9,800 people read it 9,800 times).
    known AS (
      SELECT c2.teammate_id, min(c2.per_user_limit) AS lowest_known
        FROM covering c2
        JOIN m365_policy_service ps ON ps.policy_id = c2.policy_id AND ps.enabled
        JOIN used_services us ON us.teammate_id = c2.teammate_id AND us.service_id = ps.service_id
       GROUP BY c2.teammate_id
    ),
    joined AS (
      SELECT p.teammate_id, p.credits, p.lowest, p.limits, k.lowest_known
        FROM per_person p LEFT JOIN known k ON k.teammate_id = p.teammate_id
    )
    SELECT teammate_id, credits,
           CASE WHEN lowest IS NULL THEN 'none'
                WHEN credits < lowest THEN 'under'
                WHEN limits = 1 THEN 'over'
                WHEN lowest_known IS NOT NULL AND credits >= lowest_known THEN 'over'
                ELSE 'mixed' END AS state,
           CASE WHEN lowest IS NULL THEN NULL
                WHEN credits < lowest THEN lowest
                WHEN limits = 1 THEN lowest
                WHEN lowest_known IS NOT NULL AND credits >= lowest_known THEN lowest_known
                END AS limit_value,
           lowest, limits, lowest_known
      FROM joined`
}

export interface M365UnitLimitCount {
  asOf: string
  partial: boolean
  atOrOver: number
  onProjectWithBudgetLeft: number
  notCountedMixed: number
}

export interface M365LimitHolder {
  teammateId: string
  credits: number
  limit: number | null
  budgetLeft: boolean
}

export interface M365LimitCount extends M365UnitLimitCount {
  holders: M365LimitHolder[]
}

// why(perf): people is given the settled day because the person set is read over the same window the limits are judged on.
export async function limitCountFor(
  db: Db,
  people: ((asOf: string) => SQL | null) | null,
  monthStart: string,
  lastDay: string,
  nowIso: string,
): Promise<M365LimitCount | null> {
  const { read, asOf } = await limitReadAndAsOf(db, monthStart, lastDay)
  if (!read.readable || !asOf) return null
  const rows = [
    ...(await db.execute<{ teammate_id: string; state: M365LimitState; credits: string; limit_value: string | null }>(
      personLimitsSql(monthStart, asOf, people ? people(asOf) : null),
    )),
  ]
  const overRows = rows.filter((r) => r.state === 'over')
  const over = overRows.map((r) => r.teammate_id)
  const mixed = rows.filter((r) => r.state === 'mixed').length
  let left = new Set<string>()
  if (over.length) {
    const memberships = [
      ...(await db.execute<{ teammate_id: string; project_id: string }>(sql`
        SELECT DISTINCT pa.teammate_id::text AS teammate_id, pa.project_id::text AS project_id
          FROM project_assignment pa
          JOIN project p ON p.id = pa.project_id
         WHERE pa.teammate_id = ANY(${sql.param(over)}::uuid[])
           AND pa.effective @> ${nowIso}::timestamptz
           AND (p.end_date IS NULL OR p.end_date > ${nowIso}::timestamptz)`)),
    ]
    const projectIds = [...new Set(memberships.map((m) => m.project_id))]
    if (projectIds.length) {
      // why(perf): the settled days come from the daily rollup, as the projects cards read them; the live lane for a month of every project is seconds at volume.
      const window = { startIso: `${monthStart}T00:00:00.000Z`, endIso: nowIso }
      const rollup = await projectTotalsBasis(db as never, nowIso, window)
      const spend = await completeProjectSpend(db as never, window, { projectIds, rollup })
      const caps = await fetchProjectAllocations(db as never, projectIds, window)
      const open = new Set(projectIds.filter((id) => (caps.get(id) ?? 0) > 0 && (spend.get(id)?.costUsd ?? 0) < caps.get(id)!))
      left = new Set(memberships.filter((m) => open.has(m.project_id)).map((m) => m.teammate_id))
    }
  }
  return {
    asOf,
    partial: read.partial,
    atOrOver: over.length,
    onProjectWithBudgetLeft: left.size,
    notCountedMixed: mixed,
    holders: overRows.map((r) => ({
      teammateId: r.teammate_id,
      credits: Number(r.credits),
      limit: r.limit_value === null ? null : Number(r.limit_value),
      budgetLeft: left.has(r.teammate_id),
    })),
  }
}

export async function unitLimitCount(
  db: Db,
  unitId: string,
  monthStart: string,
  lastDay: string,
  nowIso: string,
): Promise<M365UnitLimitCount | null> {
  const r = await limitCountFor(
    db,
    (asOf) => sql`(SELECT DISTINCT d.teammate_id FROM m365_person_day d
                    WHERE d.cost_owning_unit_id = ${unitId}::uuid AND d.day >= ${monthStart}::date AND d.day <= ${asOf}::date)`,
    monthStart,
    lastDay,
    nowIso,
  )
  if (!r) return null
  return { asOf: r.asOf, partial: r.partial, atOrOver: r.atOrOver, onProjectWithBudgetLeft: r.onProjectWithBudgetLeft, notCountedMixed: r.notCountedMixed }
}

// why(perf): the whole company is read person by person on the (teammate_id, day) key, never as a group-by over the month's rows.
export function regionLimitPeople(regionId: string | null, monthStart: string): (asOf: string) => SQL {
  if (regionId === null) return () => sql`(SELECT t.id AS teammate_id FROM teammate t)`
  return (asOf) => sql`(SELECT DISTINCT d.teammate_id FROM m365_person_day d
                         WHERE d.region_id = ${regionId}::uuid AND d.day >= ${monthStart}::date AND d.day <= ${asOf}::date)`
}
