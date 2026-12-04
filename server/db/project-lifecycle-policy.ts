import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'

export interface LifecyclePolicy {
  graceHours: number
  warnDays: number
}

export const DEFAULT_LIFECYCLE_POLICY: LifecyclePolicy = { graceHours: 2, warnDays: 7 }

type AnyDb = PostgresJsDatabase<Record<string, unknown>>

interface PolicyRow extends Record<string, unknown> {
  scope_type: string
  scope_id: string | null
  grace_hours: number
  warn_days: number
}

function toPolicy(r: Pick<PolicyRow, 'grace_hours' | 'warn_days'>): LifecyclePolicy {
  return { graceHours: Number(r.grace_hours), warnDays: Number(r.warn_days) }
}

function scopeMatch(scopeType: 'platform' | 'region', scopeId: string | null): SQL {
  return scopeType === 'platform'
    ? sql`scope_type = 'platform'`
    : sql`scope_type = 'region' AND scope_id = ${scopeId}::uuid`
}

export async function resolveProjectLifecyclePolicy(
  db: AnyDb,
  regionId: string | null,
): Promise<LifecyclePolicy> {
  const rows = await db.execute<PolicyRow>(sql`
    SELECT scope_type, scope_id::text AS scope_id, grace_hours, warn_days
      FROM project_lifecycle_policy
     WHERE scope_type = 'platform'
        OR (scope_type = 'region' AND scope_id = ${regionId}::uuid)
     ORDER BY (scope_type = 'region') DESC
     LIMIT 1
  `)
  const row = [...rows][0]
  return row ? toPolicy(row) : DEFAULT_LIFECYCLE_POLICY
}

export async function loadLifecyclePolicyResolver(
  db: AnyDb,
): Promise<(regionId: string | null) => LifecyclePolicy> {
  const rows = await db.execute<PolicyRow>(sql`
    SELECT scope_type, scope_id::text AS scope_id, grace_hours, warn_days
      FROM project_lifecycle_policy
  `)
  let platform = DEFAULT_LIFECYCLE_POLICY
  const byRegion = new Map<string, LifecyclePolicy>()
  for (const r of rows) {
    if (r.scope_type === 'platform') platform = toPolicy(r)
    else if (r.scope_id) byRegion.set(r.scope_id, toPolicy(r))
  }
  return (regionId) => (regionId ? byRegion.get(regionId) ?? platform : platform)
}

export async function getLifecyclePolicyRow(
  db: AnyDb,
  scope: { scopeType: 'platform'; scopeId?: null } | { scopeType: 'region'; scopeId: string },
): Promise<LifecyclePolicy | null> {
  const match = scopeMatch(scope.scopeType, scope.scopeType === 'region' ? scope.scopeId : null)
  const rows = await db.execute<PolicyRow>(sql`
    SELECT scope_type, scope_id::text AS scope_id, grace_hours, warn_days
      FROM project_lifecycle_policy WHERE ${match} LIMIT 1
  `)
  const row = [...rows][0]
  return row ? toPolicy(row) : null
}

export async function upsertLifecyclePolicy(
  db: AnyDb,
  opts: {
    scopeType: 'platform' | 'region'
    scopeId: string | null
    graceHours: number
    warnDays: number
    updatedBy: string | null
  },
): Promise<void> {
  if (opts.scopeType === 'region') {
    await db.execute(sql`
      INSERT INTO project_lifecycle_policy (scope_type, scope_id, grace_hours, warn_days, updated_by)
      VALUES ('region', ${opts.scopeId}::uuid, ${opts.graceHours}, ${opts.warnDays}, ${opts.updatedBy}::uuid)
      ON CONFLICT (scope_id) WHERE scope_type = 'region'
      DO UPDATE SET grace_hours = EXCLUDED.grace_hours,
                    warn_days   = EXCLUDED.warn_days,
                    updated_by  = EXCLUDED.updated_by,
                    updated_at  = now()
    `)
    return
  }
  await db.execute(sql`
    INSERT INTO project_lifecycle_policy (scope_type, scope_id, grace_hours, warn_days, updated_by)
    VALUES ('platform', NULL, ${opts.graceHours}, ${opts.warnDays}, ${opts.updatedBy}::uuid)
    ON CONFLICT DO NOTHING
  `)
  await db.execute(sql`
    UPDATE project_lifecycle_policy
       SET grace_hours = ${opts.graceHours}, warn_days = ${opts.warnDays},
           updated_by = ${opts.updatedBy}::uuid, updated_at = now()
     WHERE scope_type = 'platform'
  `)
}

export async function clearRegionLifecyclePolicy(db: AnyDb, regionId: string): Promise<boolean> {
  const del = await db.execute(sql`
    DELETE FROM project_lifecycle_policy
     WHERE scope_type = 'region' AND scope_id = ${regionId}::uuid
     RETURNING id::text AS id
  `)
  return [...del].length > 0
}
