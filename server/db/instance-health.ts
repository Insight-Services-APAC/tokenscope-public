import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'

type AnyDb = PostgresJsDatabase<Record<string, unknown>>

export const BEARER_AUTH_FAILED = 'bearer-auth-failed'

export function openBearerFailureExists(instanceIdExpr: SQL): SQL {
  return sql`EXISTS (
    SELECT 1 FROM instance_attestation_health h
     WHERE h.instance_id = ${instanceIdExpr}
       AND h.status = ${BEARER_AUTH_FAILED}
       AND h.resolved_at IS NULL)`
}

export async function recordBearerAuthFailed(db: AnyDb, instanceId: string): Promise<void> {
  await db.execute(sql`
    INSERT INTO instance_attestation_health (instance_id, status, payload)
    SELECT ${instanceId}::uuid, ${BEARER_AUTH_FAILED}, '{"detectedBy":"bearer-endpoint"}'::jsonb
     WHERE NOT EXISTS (
       SELECT 1 FROM instance_attestation_health
        WHERE instance_id = ${instanceId}::uuid
          AND status = ${BEARER_AUTH_FAILED}
          AND resolved_at IS NULL
     )
    ON CONFLICT DO NOTHING
  `)
}

export async function resolveBearerAuthFailed(db: AnyDb, instanceId: string): Promise<void> {
  await db.execute(sql`
    UPDATE instance_attestation_health
       SET resolved_at = now()
     WHERE instance_id = ${instanceId}::uuid
       AND status = ${BEARER_AUTH_FAILED}
       AND resolved_at IS NULL
  `)
}
