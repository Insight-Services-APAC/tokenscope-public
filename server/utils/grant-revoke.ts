import { createError } from 'h3'
import { and, eq, isNull, sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { schema } from '../db'
import { lockLiveDevicesOf } from './device-lifecycle'

type Db = PostgresJsDatabase<Record<string, unknown>>

export interface RevokableGrant {
  id: string
  teammateId: string
  scope: string
  revokedAt: Date | null
  instanceId: string | null
}

export interface GrantRevokeResult {
  revoked: boolean
  isEmit: boolean
  instancesEnded: number
}

export function grantIsEmit(scope: string): boolean {
  return scope.split(' ').filter(Boolean).includes('tokenscope.emit')
}

export async function revokeGrant(db: Db, grant: RevokableGrant): Promise<GrantRevokeResult> {
  const now = new Date()
  const isEmit = grantIsEmit(grant.scope)

  if (isEmit && grant.instanceId) {
    await db.execute(sql`
      SELECT 1 FROM instance_attestation
       WHERE instance_id = ${grant.instanceId}::uuid AND ts_actual_end IS NULL
         FOR UPDATE
    `)
  } else if (isEmit) {
    await lockLiveDevicesOf(db as never, grant.teammateId)
  }
  const current = await db.execute<{ revoked: boolean; teammate_id: string; instance_id: string | null }>(sql`
    SELECT revoked_at IS NOT NULL AS revoked, teammate_id::text AS teammate_id, instance_id::text AS instance_id
      FROM oauth_token WHERE id = ${grant.id}::uuid FOR UPDATE
  `)
  const row = [...current][0]
  if (!row || row.revoked) return { revoked: false, isEmit, instancesEnded: 0 }
  if (row.teammate_id !== grant.teammateId || row.instance_id !== grant.instanceId) {
    throw createError({ statusCode: 409, statusMessage: 'The grant changed while it was being revoked; reload and retry.' })
  }

  let instancesEnded = 0
  if (isEmit) {
    const target = grant.instanceId
      ? eq(schema.instanceAttestation.instanceId, grant.instanceId)
      : eq(schema.instanceAttestation.teammateId, grant.teammateId)
    const ended = await db
      .update(schema.instanceAttestation)
      .set({ tsActualEnd: now })
      .where(and(target, isNull(schema.instanceAttestation.tsActualEnd)))
      .returning({ instanceId: schema.instanceAttestation.instanceId })
    instancesEnded = ended.length
  }

  await db
    .update(schema.oauthToken)
    .set({ revokedAt: now })
    .where(and(eq(schema.oauthToken.id, grant.id), isNull(schema.oauthToken.revokedAt)))

  return { revoked: true, isEmit, instancesEnded }
}
