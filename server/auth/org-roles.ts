// why(rbac): RLS is inert at runtime, so every cost-owner and PM read path must call these gates app-side.
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { GOV_PROJECTS_PM_OWN_REGION_ONLY } from '../utils/governance-settings'

type Db = PostgresJsDatabase<Record<string, unknown>>

export async function getOwnedCostCentreIds(db: Db, teammateId: string): Promise<string[]> {
  const rows = await db.execute<{ org_unit_id: string }>(sql`
    SELECT org_unit_id::text AS org_unit_id
    FROM cou_owner
    WHERE teammate_id = ${teammateId}::uuid AND revoked_at IS NULL
  `)
  return [...rows].map((r) => r.org_unit_id)
}

export async function getActiveOwnedCostCentreIds(db: Db, teammateId: string): Promise<string[]> {
  const rows = await db.execute<{ org_unit_id: string }>(sql`
    SELECT co.org_unit_id::text AS org_unit_id
    FROM cou_owner co
    JOIN org_unit ou ON ou.id = co.org_unit_id
    WHERE co.teammate_id = ${teammateId}::uuid AND co.revoked_at IS NULL AND ou.retired_at IS NULL AND ou.is_cost_owning_unit
  `)
  return [...rows].map((r) => r.org_unit_id)
}

export async function isProjectManager(
  db: Db,
  teammateId: string,
  projectId: string,
  at?: string,
): Promise<boolean> {
  const instant = at === undefined ? sql`now()` : sql`${at}::timestamptz`
  const rows = await db.execute<{ ok: boolean }>(sql`
    SELECT TRUE AS ok
    FROM project_assignment
    WHERE project_id = ${projectId}::uuid
      AND teammate_id = ${teammateId}::uuid
      AND role = 'manager'
      AND effective @> ${instant}
    LIMIT 1
  `)
  return [...rows].length > 0
}

// why(rbac): no role-only budget-authority shortcut; handlers inline the dual gate where the region scope predicate applies.

export type ProjectCreatorActor =
  | { kind: 'teammate'; teammateId: string }
  | { kind: 'connector'; connectorId: string }

export type CanCreateProjectsVerdict =
  | { ok: true }
  | { ok: false; reason: 'not-on-list' | 'outside-own-region' | 'no-placement-region' | 'connector-unsupported' }

async function activeProjectManager(db: Db, teammateId: string): Promise<{ region_id: string | null } | null> {
  const rows = await db.execute<{ region_id: string | null }>(sql`
    SELECT t.region_id::text AS region_id
    FROM teammate t
    WHERE t.id = ${teammateId}::uuid
      AND t.is_active
      AND EXISTS (SELECT 1 FROM project_manager_grant g
                   WHERE g.teammate_id = t.id AND g.revoked_at IS NULL)
  `)
  return [...rows][0] ?? null
}

export async function isActiveProjectManager(db: Db, teammateId: string): Promise<boolean> {
  return (await activeProjectManager(db, teammateId)) !== null
}

export async function pmOwnRegionOnly(db: Db): Promise<boolean> {
  const rows = await db.execute<{ v: string }>(sql`
    SELECT value_numeric::text AS v FROM governance_setting
    WHERE key = ${GOV_PROJECTS_PM_OWN_REGION_ONLY} AND scope_type = 'platform'
  `)
  const row = [...rows][0]
  if (!row) {
    throw new Error(`governance_setting has no platform row for '${GOV_PROJECTS_PM_OWN_REGION_ONLY}' (mig 0164)`)
  }
  return Number(row.v) === 1
}

export async function canCreateProjects(
  db: Db,
  actor: ProjectCreatorActor,
  regionId: string,
): Promise<CanCreateProjectsVerdict> {
  if (actor.kind === 'connector') return { ok: false, reason: 'connector-unsupported' }
  const holder = await activeProjectManager(db, actor.teammateId)
  if (!holder) return { ok: false, reason: 'not-on-list' }
  if (await pmOwnRegionOnly(db)) {
    if (!holder.region_id) return { ok: false, reason: 'no-placement-region' }
    if (holder.region_id !== regionId) return { ok: false, reason: 'outside-own-region' }
  }
  return { ok: true }
}
