import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../drizzle/schema'

type Db = PostgresJsDatabase<typeof schema>

const DEFAULT_OLDER_THAN_DAYS = 90

export async function runPendingPlacementGc(
  db: Db,
  opts?: { olderThanDays?: number },
): Promise<{ deleted: number }> {
  const olderThanDays = opts?.olderThanDays ?? DEFAULT_OLDER_THAN_DAYS
  const deleted = await db.execute<{ id: string }>(sql`
    DELETE FROM pending_placement
    WHERE placed_at IS NOT NULL
      AND placed_at < now() - (${olderThanDays} * INTERVAL '1 day')
    RETURNING id::text AS id`)
  return { deleted: deleted.length }
}
