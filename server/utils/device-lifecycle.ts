import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'

type Db = PostgresJsDatabase<Record<string, unknown>>

export async function lockLiveDevicesOf(db: Db, teammateId: string): Promise<void> {
  await db.execute(sql`
    SELECT 1 FROM instance_attestation
     WHERE teammate_id = ${teammateId}::uuid AND ts_actual_end IS NULL
     ORDER BY instance_id
       FOR UPDATE
  `)
}

export async function endLiveDevicesOf(db: Db, teammateId: string): Promise<string[]> {
  await lockLiveDevicesOf(db, teammateId)
  const rows = await db.execute<{ instance_id: string }>(sql`
    UPDATE instance_attestation SET ts_actual_end = now()
     WHERE teammate_id = ${teammateId}::uuid AND ts_actual_end IS NULL
    RETURNING instance_id::text AS instance_id
  `)
  return [...rows].map((r) => r.instance_id)
}

export async function rehomeLiveDevicesOf(
  db: Db,
  teammateId: string,
  placement: { regionId: string; orgUnitId: string },
): Promise<string[]> {
  await lockLiveDevicesOf(db, teammateId)
  const rows = await db.execute<{ instance_id: string }>(sql`
    UPDATE instance_attestation
       SET region_id = ${placement.regionId}::uuid, org_unit_id = ${placement.orgUnitId}::uuid
     WHERE teammate_id = ${teammateId}::uuid AND ts_actual_end IS NULL AND ts_purged IS NULL
    RETURNING instance_id::text AS instance_id
  `)
  return [...rows].map((r) => r.instance_id).sort()
}

export async function followPlacement(db: Db, teammateId: string): Promise<string[]> {
  const rows = await db.execute<{ region_id: string; org_unit_id: string }>(sql`
    SELECT region_id::text AS region_id, org_unit_id::text AS org_unit_id
      FROM teammate WHERE id = ${teammateId}::uuid AND NOT provisional
  `)
  const tm = [...rows][0]
  if (!tm) return []
  return rehomeLiveDevicesOf(db, teammateId, { regionId: tm.region_id, orgUnitId: tm.org_unit_id })
}
