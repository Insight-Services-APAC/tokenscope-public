// why(rbac): the authorisation is not parameterised: the teammate must exist, requireRegionScope runs against the teammate's region, and the target unit must be active and in that same region.
import type { H3Event } from 'h3'
import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { requireRegionScope } from '../auth/rbac'
import { recordAuditEvent } from './audit'
import { assertOrgUnitInRegion } from './org-units'
import { PLACEMENT_AUDIT_EVENT, stripProvenanceKeys } from '../reconciliation/placement-provenance'
import { followPlacement } from '../utils/device-lifecycle'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export type PlacementTargetPolicy = 'any-active-unit' | 'cost-owning-only'

export const REHOME_REMOVED_DETAIL = 'Recorded usage no longer moves with a person: reports follow where people sit now.'

export interface PlaceTeammateOpts {
  teammateId: string
  orgUnitId: string
  targetPolicy: PlacementTargetPolicy
  caller: { teammateId: string }
  batchId?: string | null
  auditContext?: Record<string, unknown>
  ipAddress?: string | null
  userAgent?: string | null
}

export async function assertCostOwningTarget(tx: Tx, orgUnitId: string): Promise<void> {
  const rows = await tx.execute<{ is_cost_owning_unit: boolean; retired: boolean }>(sql`
    SELECT is_cost_owning_unit, (retired_at IS NOT NULL) AS retired
    FROM org_unit WHERE id = ${orgUnitId}::uuid LIMIT 1
  `)
  const unit = [...rows][0]
  if (unit && !unit.retired && unit.is_cost_owning_unit) return
  const detail =
    unit && unit.retired
      ? 'That Business Unit is retired — pick an active one.'
      : 'Placement targets must be Business Units — spend homed anywhere else still reaches no Business Unit.'
  throw createError({
    statusCode: 422,
    statusMessage: detail,
    data: {
      type: 'https://tokenscope.example.com/errors/unprocessable',
      title: 'Unprocessable',
      status: 422,
      detail,
    },
  })
}

export interface PlaceTeammateResult {
  id: string
  email: string
  regionId: string
  previousOrgUnitId: string
  orgUnitId: string
  outcome: 'placed' | 'noop'
}

export async function placeTeammate(
  event: H3Event,
  tx: Tx,
  opts: PlaceTeammateOpts,
): Promise<PlaceTeammateResult> {
  // why(rbac): lock the teammate FOR NO KEY UPDATE so region_id cannot change between the scope check and the UPDATE; FOR UPDATE would conflict with a device-first path's FOR KEY SHARE and deadlock.
  const targetRows = await tx.execute<{
    id: string
    region_id: string
    org_unit_id: string
    email: string
    provisional: boolean
  }>(sql`
    SELECT id::text AS id, region_id::text AS region_id, org_unit_id::text AS org_unit_id, email, provisional
    FROM teammate WHERE id = ${opts.teammateId}::uuid LIMIT 1
    FOR NO KEY UPDATE
  `)
  const target = [...targetRows][0]
  if (!target) throw createError({ statusCode: 404, statusMessage: 'Teammate not found' })

  await requireRegionScope(event, target.region_id)

  if (target.provisional) {
    throw createError({ statusCode: 422, statusMessage: 'A provisional teammate is placed when their device is confirmed, not by a placement move' })
  }

  // why(rbac): lock the destination FOR SHARE, not FOR UPDATE, so retire is blocked while bulk batches aimed at one cost centre neither serialise nor deadlock.
  await tx.execute(sql`SELECT 1 FROM org_unit WHERE id = ${opts.orgUnitId}::uuid FOR SHARE`)

  await assertOrgUnitInRegion(tx, {
    orgUnitId: opts.orgUnitId,
    regionId: target.region_id,
    mustBeActive: true,
    statusMessage: 'org_unit is not an active unit in the teammate region',
    data: {
      type: 'https://tokenscope.example.com/errors/unprocessable',
      title: 'Unprocessable',
      status: 422,
      detail: 'org_unit_id must reference an active org unit in the teammate\'s region.',
    },
  })

  if (opts.targetPolicy === 'cost-owning-only') await assertCostOwningTarget(tx, opts.orgUnitId)

  if (target.org_unit_id === opts.orgUnitId) {
    return {
      id: target.id,
      email: target.email,
      regionId: target.region_id,
      previousOrgUnitId: target.org_unit_id,
      orgUnitId: opts.orgUnitId,
      outcome: 'noop',
    }
  }

  await tx.execute(sql`
    UPDATE teammate
    SET org_unit_id = ${opts.orgUnitId}::uuid,
        metadata = (coalesce(metadata, '{}'::jsonb) ${stripProvenanceKeys()})
    WHERE id = ${target.id}::uuid
  `)

  const rehomedInstanceIds = await followPlacement(tx as never, target.id)

  await recordAuditEvent(tx, {
    eventType: PLACEMENT_AUDIT_EVENT,
    actorTeammateId: opts.caller.teammateId,
    actorSystem: 'admin-ui',
    subjectKind: 'teammate',
    subjectId: target.id,
    payload: {
      targetEmail: target.email,
      region_id: target.region_id,
      previousOrgUnitId: target.org_unit_id,
      newOrgUnitId: opts.orgUnitId,
      sessionsRevoked: false,
      ...(opts.batchId ? { batchId: opts.batchId } : {}),
      ...opts.auditContext,
      ...(rehomedInstanceIds.length > 0 ? { rehomedInstanceIds } : {}),
    },
    ipAddress: opts.ipAddress ?? null,
    userAgent: opts.userAgent ?? null,
  })

  return {
    id: target.id,
    email: target.email,
    regionId: target.region_id,
    previousOrgUnitId: target.org_unit_id,
    orgUnitId: opts.orgUnitId,
    outcome: 'placed',
  }
}
