// why(security): a device-bound emit credential is judged against emit_revoked_at, so a role or region change does not end telemetry.
import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'

type Db = PostgresJsDatabase<Record<string, unknown>>

const DEVICE_EMIT_SCOPE = 'tokenscope.emit'

export function deviceBoundEmitSql(token: SQL): SQL {
  return sql`(${token}.scope = ${DEVICE_EMIT_SCOPE} AND ${token}.instance_id IS NOT NULL)`
}

export async function revokeInteractiveCredentialsOf(db: Db, teammateId: string): Promise<void> {
  await db.execute(sql`
    UPDATE oauth_token t SET revoked_at = NOW()
     WHERE t.teammate_id = ${teammateId}::uuid
       AND t.revoked_at IS NULL
       AND NOT ${deviceBoundEmitSql(sql`t`)}
  `)
}
