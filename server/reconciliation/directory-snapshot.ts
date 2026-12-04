import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'

type Db = Pick<PostgresJsDatabase<Record<string, never>>, 'execute'>

export interface DirectorySnapshot {
  department: string | null
  companyName: string | null
  manager?: { oid: string | null; email: string | null }
}

export const DIRECTORY_SNAPSHOT_KEY = 'directory'

export async function captureDirectorySnapshot(
  db: Db,
  teammateId: string,
  snap: DirectorySnapshot,
): Promise<void> {
  await db.execute(sql`
    UPDATE teammate
    SET metadata = jsonb_set(
          coalesce(metadata, '{}'::jsonb),
          ARRAY[${DIRECTORY_SNAPSHOT_KEY}::text],
          CASE WHEN jsonb_typeof(metadata -> ${DIRECTORY_SNAPSHOT_KEY}::text) = 'object'
               THEN metadata -> ${DIRECTORY_SNAPSHOT_KEY}::text
               ELSE '{}'::jsonb
          END
          || jsonb_build_object(
               'department',  ${snap.department ?? null}::text,
               'companyName', ${snap.companyName ?? null}::text,
               'capturedAt',  now()
             )
          ${
            snap.manager
              ? sql`|| jsonb_build_object(
               'managerOid',   ${snap.manager.oid ?? null}::text,
               'managerEmail', ${snap.manager.email ?? null}::text)`
              : sql``
          },
          true)
    WHERE id = ${teammateId}::uuid AND personal_removed_at IS NULL`)
}
