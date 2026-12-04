import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
// why(perf): Row-generic handle so a pool and a request transaction both work; a handler must not take a second connection while holding one.
type Db = PostgresJsDatabase<Record<string, unknown>>

export async function regionForLicenseOrg(
  db: Db,
  licenseOrg: string | null | undefined,
): Promise<string | null> {
  if (!licenseOrg) return null
  const org = licenseOrg.trim()
  if (!org) return null
  const rows = await db.execute<{ region_id: string | null }>(sql`
    SELECT region_id::text AS region_id
    FROM provider_org
    WHERE provider = 'github' AND lower(external_org_id) = lower(${org})
    LIMIT 1
  `)
  return rows[0]?.region_id ?? null
}
