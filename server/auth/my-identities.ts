// why(security): identity-map rows count regardless of verified_at; unverified self-links are trusted, with uniqueness and audit as backstop.
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'

export async function resolveMyEmails(
  db: PostgresJsDatabase<typeof schema>,
  teammateId: string,
): Promise<string[]> {
  const rows = await db.execute<{ email: string }>(sql`
    SELECT lower(email) AS email FROM teammate WHERE id = ${teammateId}::uuid
    UNION
    SELECT lower(identifier) AS email FROM teammate_identity_map
      WHERE teammate_id = ${teammateId}::uuid AND identifier_kind = 'email'
  `)
  return [...rows].map((r) => r.email).filter(Boolean)
}
