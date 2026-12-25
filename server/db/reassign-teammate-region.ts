// why(rbac): re-scoping a teammate changes what they can see, so revoked_at is bumped and their sessions and interactive credentials die.
import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { recordAuditEvent } from './audit'
import { unplacedOrgUnitIdForRegion } from '../auth/placement-home'
import { revokeInteractiveCredentialsOf } from '../auth/emit-revocation'
import { refuseDemoReaderChange } from '../auth/shared-demo'
import { followPlacement } from '../utils/device-lifecycle'
import { stripProvenanceKeys } from '../reconciliation/placement-provenance'
import { REGION_AUDIT_EVENT } from '../reconciliation/placement-manual'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface ReassignTeammateRegionOpts {
  teammateId: string
  regionId: string
  orgUnitId?: string
  caller: { teammateId: string }
  demoReaders: readonly string[] | undefined
  batchId?: string | null
  auditContext?: Record<string, unknown>
  ipAddress?: string | null
  userAgent?: string | null
}

export interface ReassignTeammateRegionResult {
  previousRegionId: string
  newRegionId: string
  orgUnitId: string
  rehomedInstanceIds: string[]
}

export async function reassignTeammateRegion(
  tx: Tx,
  opts: ReassignTeammateRegionOpts,
): Promise<ReassignTeammateRegionResult> {
  const targetRows = await tx.execute<{ id: string; region_id: string; email: string; provisional: boolean }>(sql`
    SELECT id::text AS id, region_id::text AS region_id, email, provisional
    FROM teammate WHERE id = ${opts.teammateId}::uuid LIMIT 1
    FOR NO KEY UPDATE
  `)
  const target = [...targetRows][0]
  if (!target) throw createError({ statusCode: 404, statusMessage: 'Teammate not found' })
  refuseDemoReaderChange(opts.demoReaders, target.email)
  if (target.provisional) {
    throw createError({ statusCode: 422, statusMessage: 'A provisional teammate is placed when their device is confirmed, not by a placement move' })
  }

  const regionRows = await tx.execute<{ id: string }>(
    sql`SELECT id::text AS id FROM region WHERE id = ${opts.regionId}::uuid LIMIT 1`,
  )
  if ([...regionRows].length === 0) throw createError({ statusCode: 422, statusMessage: 'Unknown region' })

  let orgUnitId = opts.orgUnitId
  if (orgUnitId) {
    const ouRows = await tx.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM org_unit WHERE id = ${orgUnitId}::uuid AND region_id = ${opts.regionId}::uuid LIMIT 1
    `)
    if ([...ouRows].length === 0) throw createError({ statusCode: 422, statusMessage: 'org_unit not in target region' })
  } else {
    orgUnitId = await unplacedOrgUnitIdForRegion(tx, opts.regionId)
  }

  await tx.execute(sql`
    UPDATE teammate
    SET region_id = ${opts.regionId}::uuid, org_unit_id = ${orgUnitId}::uuid, revoked_at = NOW(),
        metadata = (coalesce(metadata, '{}'::jsonb) ${stripProvenanceKeys()})
    WHERE id = ${target.id}::uuid
  `)
  const rehomedInstanceIds = await followPlacement(tx as never, target.id)
  await revokeInteractiveCredentialsOf(tx as never, target.id)

  await recordAuditEvent(tx, {
    eventType: REGION_AUDIT_EVENT,
    actorTeammateId: opts.caller.teammateId,
    actorSystem: 'admin-ui',
    subjectKind: 'teammate',
    subjectId: target.id,
    payload: {
      previousRegionId: target.region_id,
      newRegionId: opts.regionId,
      newOrgUnitId: orgUnitId,
      targetEmail: target.email,
      sessionsRevoked: true,
      rehomedInstanceIds,
      ...(opts.batchId ? { batchId: opts.batchId } : {}),
      ...opts.auditContext,
    },
    ipAddress: opts.ipAddress ?? null,
    userAgent: opts.userAgent ?? null,
  })
  return { previousRegionId: target.region_id, newRegionId: opts.regionId, orgUnitId, rehomedInstanceIds }
}
