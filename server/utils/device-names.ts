import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export async function ownDeviceNames(
  tx: Tx,
  teammateId: string,
  instanceIds: readonly (string | null | undefined)[],
): Promise<Map<string, string>> {
  const ids = [...new Set(instanceIds.filter((v): v is string => typeof v === 'string' && v !== ''))]
  const out = new Map<string, string>()
  if (!ids.length) return out
  const rows = await tx.execute<{ instance_id: string; display_name: string } & Record<string, unknown>>(sql`
    SELECT ia.instance_id::text AS instance_id, ia.display_name
      FROM instance_attestation ia
     WHERE ia.teammate_id = ${teammateId}::uuid
       AND ia.display_name IS NOT NULL
       AND ia.instance_id::text IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})
  `)
  for (const r of rows) out.set(r.instance_id, r.display_name)
  return out
}
