import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import type { Session } from '../utils/auth'
import { placedBelowRegionRootPredicate } from '../auth/org-subtree-scope'
import { isPlatformAdmin } from '../../shared/auth/roles'
import { HOLDING_UNIT_TYPE } from '../../shared/placement/holding-nodes'

type Tx = PostgresJsDatabase<typeof schema>

export type Caller = Pick<Session, 'teammateId' | 'role' | 'regionId' | 'orgPath'>

export function isAssignAdmin(caller: Caller): boolean {
  return isPlatformAdmin(caller.role) || caller.role === 'admin'
}

export function peopleAuthorityPredicate(caller: Caller, ref: string): SQL {
  const path = sql.raw(`${ref}.path`)
  const region = sql.raw(`${ref}.region_id`)
  if (isPlatformAdmin(caller.role)) return sql`TRUE`
  if (caller.role === 'admin') return sql`(${region} = ${caller.regionId}::uuid)`
  const owner = sql`EXISTS (
      SELECT 1 FROM cou_owner co JOIN org_unit bu ON bu.id = co.org_unit_id
       WHERE co.teammate_id = ${caller.teammateId}::uuid AND co.revoked_at IS NULL AND bu.retired_at IS NULL
         AND bu.is_cost_owning_unit AND bu.region_id = ${region} AND ${path} <@ bu.path)`
  if (caller.role === 'manager' && caller.orgPath) {
    return sql`((${region} = ${caller.regionId}::uuid AND ${path} <@ ${caller.orgPath}::ltree
                 AND ${placedBelowRegionRootPredicate({ regionId: caller.regionId, orgPath: caller.orgPath })}) OR ${owner})`
  }
  return sql`(${owner})`
}

export async function hasOrgTree(tx: Tx): Promise<boolean> {
  const [r] = await tx.execute<{ ok: boolean }>(sql`
    SELECT EXISTS (SELECT 1 FROM org_unit
                    WHERE parent_id IS NOT NULL AND unit_type <> ${HOLDING_UNIT_TYPE} AND retired_at IS NULL) AS ok`)
  return r?.ok === true
}

export interface TargetCheck {
  peopleOutside: string[]
  unitsOutside: string[]
}

export async function checkTargets(
  tx: Tx,
  caller: Caller,
  people: string[],
  units: string[],
  kept: { people: string[]; units: string[] } = { people: [], units: [] },
): Promise<TargetCheck> {
  const peopleOutside: string[] = []
  const unitsOutside: string[] = []
  if (people.length > 0) {
    const ok = await tx.execute<{ id: string }>(sql`
      SELECT t.id::text AS id
        FROM teammate t JOIN org_unit u ON u.id = t.org_unit_id
       WHERE t.id = ANY(${sql.param(people)}::uuid[])
         AND (NOT t.provisional OR t.id = ANY(${sql.param(kept.people)}::uuid[]))
         AND ${peopleAuthorityPredicate(caller, 'u')}`)
    const allowed = new Set([...ok].map((r) => r.id))
    for (const p of people) if (!allowed.has(p)) peopleOutside.push(p)
  }
  if (units.length > 0) {
    const ok = await tx.execute<{ id: string }>(sql`
      SELECT u.id::text AS id FROM org_unit u
       WHERE u.id = ANY(${sql.param(units)}::uuid[])
         AND ((u.retired_at IS NULL AND u.unit_type <> ${HOLDING_UNIT_TYPE}) OR u.id = ANY(${sql.param(kept.units)}::uuid[]))
         AND ${peopleAuthorityPredicate(caller, 'u')}`)
    const allowed = new Set([...ok].map((r) => r.id))
    for (const u of units) if (!allowed.has(u)) unitsOutside.push(u)
  }
  return { peopleOutside, unitsOutside }
}

export function managesProjectPredicate(caller: Caller, at: string, ref: string): SQL {
  const id = sql.raw(`${ref}.id`)
  return sql`EXISTS (SELECT 1 FROM project_assignment mpa
                      WHERE mpa.project_id = ${id} AND mpa.teammate_id = ${caller.teammateId}::uuid
                        AND mpa.role = 'manager' AND mpa.effective @> ${at}::timestamptz)`
}

export function runsProjectPredicate(caller: Caller, at: string, ref: string, couRef: string): SQL {
  if (isPlatformAdmin(caller.role)) return sql`TRUE`
  const region = sql.raw(`${ref}.region_id`)
  const couPath = sql.raw(`${couRef}.path`)
  const couRegion = sql.raw(`${couRef}.region_id`)
  const arms: SQL[] = [
    managesProjectPredicate(caller, at, ref),
    sql`EXISTS (SELECT 1 FROM cou_owner co JOIN org_unit bu ON bu.id = co.org_unit_id
                 WHERE co.teammate_id = ${caller.teammateId}::uuid AND co.revoked_at IS NULL
                   AND bu.retired_at IS NULL AND bu.is_cost_owning_unit AND bu.region_id = ${couRegion} AND ${couPath} <@ bu.path)`,
  ]
  if (caller.role === 'admin') arms.push(sql`${region} = ${caller.regionId}::uuid`)
  if (caller.role === 'manager' && caller.orgPath) {
    arms.push(sql`(${region} = ${caller.regionId}::uuid AND ${couPath} <@ ${caller.orgPath}::ltree
                   AND ${placedBelowRegionRootPredicate({ regionId: caller.regionId, orgPath: caller.orgPath })})`)
  }
  return sql`(${sql.join(arms, sql` OR `)})`
}

export async function runsProject(tx: Tx, caller: Caller, projectId: string, at: string): Promise<boolean> {
  if (isPlatformAdmin(caller.role)) return true
  const [r] = await tx.execute<{ ok: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM project p JOIN org_unit cou ON cou.id = p.cost_owning_unit_id
       WHERE p.id = ${projectId}::uuid AND ${runsProjectPredicate(caller, at, 'p', 'cou')}) AS ok`)
  return r?.ok === true
}

export async function mayAssignAnyone(tx: Tx, caller: Caller): Promise<boolean> {
  if (isAssignAdmin(caller)) return true
  const [r] = await tx.execute<{ ok: boolean }>(sql`
    SELECT EXISTS (SELECT 1 FROM org_unit u
                    WHERE u.retired_at IS NULL AND u.unit_type <> ${HOLDING_UNIT_TYPE}
                      AND ${peopleAuthorityPredicate(caller, 'u')}) AS ok`)
  return r?.ok === true
}

export function coversAllPredicate(caller: Caller, ref: SQL): SQL {
  if (isPlatformAdmin(caller.role)) return sql`TRUE`
  return sql`NOT EXISTS (
      SELECT 1 FROM usage_assignment_target t
        LEFT JOIN teammate tm ON tm.id = t.teammate_id
        LEFT JOIN org_unit u ON u.id = COALESCE(t.org_unit_id, tm.org_unit_id)
       WHERE t.assignment_id = ${ref}
         AND NOT COALESCE(u.id IS NOT NULL AND ${peopleAuthorityPredicate(caller, 'u')}, FALSE))`
}

export async function coversAllTargets(tx: Tx, caller: Caller, assignmentId: string): Promise<boolean> {
  const [r] = await tx.execute<{ ok: boolean }>(sql`
    SELECT ${coversAllPredicate(caller, sql`${assignmentId}::uuid`)} AS ok`)
  return r?.ok === true
}

// why(rbac): the creator's CURRENT role, region and placement; an inactive creator has no authority. 'any' is for an assignment in force: people change teams, and one who moved must not leave its maker unable to end or correct it.
export async function couldAssignToday(tx: Tx, assignmentId: string, creatorId: string, over: 'all' | 'any'): Promise<boolean> {
  return (await couldAssignTodayEach(tx, [{ assignmentId, creatorId, over }])).has(assignmentId)
}

export interface MakerCheck {
  assignmentId: string
  creatorId: string
  over: 'all' | 'any'
}

// why(perf): a page of assignments is judged with three reads and at most two per creator, not a few per row.
export async function couldAssignTodayEach(tx: Tx, checks: readonly MakerCheck[]): Promise<Set<string>> {
  const able = new Set<string>()
  if (checks.length === 0) return able
  const makers = [
    ...(await tx.execute<{ id: string; role: Caller['role']; region_id: string; org_path: string | null }>(sql`
      SELECT t.id::text AS id, t.role, t.region_id::text AS region_id, u.path::text AS org_path
        FROM teammate t LEFT JOIN org_unit u ON u.id = t.org_unit_id
       WHERE t.is_active AND t.id = ANY(${sql.param([...new Set(checks.map((c) => c.creatorId))])}::uuid[])`)),
  ]
  const targets = [
    ...(await tx.execute<{ assignment_id: string; teammate_id: string | null; org_unit_id: string | null }>(sql`
      SELECT assignment_id::text AS assignment_id, teammate_id::text AS teammate_id, org_unit_id::text AS org_unit_id
        FROM usage_assignment_target WHERE assignment_id = ANY(${sql.param([...new Set(checks.map((c) => c.assignmentId))])}::uuid[])`)),
  ]
  const orgTree = await hasOrgTree(tx)
  for (const m of makers) {
    const mine = checks.filter((c) => c.creatorId === m.id)
    if (isPlatformAdmin(m.role)) {
      for (const c of mine) able.add(c.assignmentId)
      continue
    }
    const caller = { teammateId: m.id, role: m.role, regionId: m.region_id, orgPath: m.org_path ?? '' }
    if (!isAssignAdmin(caller) && !orgTree) continue
    const ids = new Set(mine.map((c) => c.assignmentId))
    const named = targets.filter((t) => ids.has(t.assignment_id))
    const people = [...new Set(named.flatMap((t) => (t.teammate_id ? [t.teammate_id] : [])))]
    const units = [...new Set(named.flatMap((t) => (t.org_unit_id ? [t.org_unit_id] : [])))]
    const check = await checkTargets(tx, caller, people, units, { people, units })
    const outside = new Set([...check.peopleOutside, ...check.unitsOutside])
    for (const c of mine) {
      const own = named.filter((t) => t.assignment_id === c.assignmentId)
      const lost = own.filter((t) => outside.has((t.teammate_id ?? t.org_unit_id)!)).length
      if (c.over === 'all' ? lost === 0 : lost < own.length) able.add(c.assignmentId)
    }
  }
  return able
}

const REACHABLE = sql`is_active AND signed_in_at IS NOT NULL`

export async function assignmentRecipients(
  tx: Tx,
  a: { id: string; created_by: string; status: string },
): Promise<{ assignerActs: boolean; ids: string[] }> {
  const [own] = await tx.execute<{ ok: boolean }>(sql`
    SELECT (${REACHABLE}) AS ok FROM teammate WHERE id = ${a.created_by}::uuid`)
  if (own?.ok === true && (a.status !== 'active' || (await couldAssignToday(tx, a.id, a.created_by, 'any')))) {
    return { assignerActs: true, ids: [a.created_by] }
  }
  const rows = await tx.execute<{ id: string; tier: number }>(sql`
    WITH tgt AS (
      SELECT u.id, u.region_id, u.path
        FROM usage_assignment_target t
        LEFT JOIN teammate tm ON tm.id = t.teammate_id
        LEFT JOIN org_unit u ON u.id = COALESCE(t.org_unit_id, tm.org_unit_id)
       WHERE t.assignment_id = ${a.id}::uuid
    ),
    reach AS (
      SELECT co.teammate_id AS id, bu.region_id, bu.path
        FROM cou_owner co JOIN org_unit bu ON bu.id = co.org_unit_id
       WHERE co.revoked_at IS NULL AND bu.retired_at IS NULL AND bu.is_cost_owning_unit
      UNION ALL
      SELECT m.id, home.region_id, home.path
        FROM teammate m
        JOIN org_unit placed ON placed.id = m.org_unit_id
        JOIN org_unit home ON home.region_id = m.region_id AND home.path = placed.path
       WHERE m.role = 'manager'
         AND home.unit_type <> ${HOLDING_UNIT_TYPE} AND home.parent_id IS NOT NULL AND home.code <> 'default'
    ),
    near AS (
      SELECT p.id FROM (SELECT DISTINCT id FROM reach) p
       WHERE NOT EXISTS (
         SELECT 1 FROM tgt
          WHERE NOT EXISTS (SELECT 1 FROM reach r
                             WHERE r.id = p.id AND tgt.id IS NOT NULL
                               AND r.region_id = tgt.region_id AND tgt.path <@ r.path))
    )
    SELECT t.id::text AS id, 1 AS tier
      FROM teammate t
     WHERE t.id IN (SELECT id FROM near) AND ${REACHABLE} AND EXISTS (SELECT 1 FROM tgt)
    UNION ALL
    SELECT t.id::text AS id, 2 AS tier
      FROM teammate t
     WHERE t.role = 'admin' AND ${REACHABLE} AND EXISTS (SELECT 1 FROM tgt)
       AND NOT EXISTS (SELECT 1 FROM tgt WHERE tgt.id IS NULL OR tgt.region_id <> t.region_id)
    UNION ALL
    SELECT t.id::text AS id, 3 AS tier
      FROM teammate t
     WHERE t.role = 'platform-admin' AND ${REACHABLE}
     ORDER BY tier, id`)
  const all = [...rows]
  const nearest = all.length > 0 ? Number(all[0]!.tier) : 0
  return { assignerActs: false, ids: all.filter((r) => Number(r.tier) === nearest).map((r) => r.id) }
}
