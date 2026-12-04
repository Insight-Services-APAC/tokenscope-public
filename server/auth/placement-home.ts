// why(rls): a region-less caller must resolve a region explicitly; a helper that invents one makes silent cross-region placement.
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { UNPLACED_UNIT_CODE, HOLDING_UNIT_TYPE } from '../../shared/placement/holding-nodes'

type Db = PostgresJsDatabase<Record<string, unknown>>

export async function unplacedOrgUnitIdForRegion(db: Db, regionId: string): Promise<string> {
  await db.execute(sql`
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    SELECT gen_random_uuid(), r.id,
           (regexp_replace(r.code, '[^a-z0-9]', '_', 'g') || '_unplaced')::ltree,
           ${UNPLACED_UNIT_CODE}, 'Unplaced', ${HOLDING_UNIT_TYPE}, false
    FROM region r WHERE r.id = ${regionId}::uuid
    ON CONFLICT (region_id, code) DO NOTHING`)
  const rows = await db.execute<{ id: string }>(sql`
    SELECT id::text AS id FROM org_unit
    WHERE region_id = ${regionId}::uuid AND code = ${UNPLACED_UNIT_CODE} LIMIT 1`)
  const id = [...rows][0]?.id
  if (!id) throw new Error(`placement: failed to create ${UNPLACED_UNIT_CODE} holding node for region ${regionId}`)
  return id
}

export async function resolveDefaultRegionId(db: Db): Promise<string | null> {
  const rows = await db.execute<{ id: string }>(sql`
    SELECT id::text AS id FROM region ORDER BY code ASC LIMIT 1`)
  return [...rows][0]?.id ?? null
}
