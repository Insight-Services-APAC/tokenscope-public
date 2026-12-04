import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export const TAGGING_GUIDANCE_MAX = 4000

// why(invariant): a platform admin may name any region id, so an unknown region is a 404 on read and write alike rather than an empty answer or a foreign-key 500.
export async function assertRegionExists(tx: Tx, regionId: string): Promise<void> {
  const known = [...(await tx.execute<{ ok: number }>(sql`SELECT 1 AS ok FROM region WHERE id = ${regionId}::uuid`))]
  if (known.length === 0) throw createError({ statusCode: 404, statusMessage: 'Region not found' })
}

// why(security): the region is named in the SQL because RLS does not execute for the app connection.
export async function readTaggingGuidance(tx: Tx, regionId: string): Promise<string> {
  const rows = [
    ...(await tx.execute<{ body: string }>(sql`
      SELECT body FROM tagging_guidance WHERE region_id = ${regionId}::uuid`)),
  ]
  return rows[0]?.body ?? ''
}

export async function writeTaggingGuidance(
  tx: Tx,
  regionId: string,
  body: string,
  updatedBy: string,
): Promise<void> {
  if (body.trim() === '') {
    await tx.execute(sql`DELETE FROM tagging_guidance WHERE region_id = ${regionId}::uuid`)
    return
  }
  await tx.execute(sql`
    INSERT INTO tagging_guidance (region_id, body, updated_by, updated_at)
    VALUES (${regionId}::uuid, ${body}, ${updatedBy}::uuid, now())
    ON CONFLICT (region_id) DO UPDATE
      SET body = EXCLUDED.body, updated_by = EXCLUDED.updated_by, updated_at = now()`)
}
