import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import { createError } from 'h3'
import { HOLDING_UNIT_TYPE } from '../../shared/placement/holding-nodes'

export function assertHoldingNodeNotCostOwning(opts: {
  unitType: string
  isCostOwningUnit: boolean
}): void {
  if (opts.unitType !== HOLDING_UNIT_TYPE || !opts.isCostOwningUnit) return
  throw createError({
    statusCode: 422,
    statusMessage: 'holding nodes cannot be Business Units',
    data: {
      type: 'https://tokenscope.example.com/errors/unprocessable',
      title: 'Unprocessable',
      status: 422,
      detail:
        'The Unplaced holding node cannot be a Business Unit. Marking it one would home every unplaced teammate\'s spend to a Business Unit nobody owns — the unhomed figure would drop to zero without a single person being placed. Place the teammates into real Business Units instead.',
    },
  })
}

export function assertHoldingNodeTypeImmutable(opts: {
  existingUnitType: string
  requestedUnitType?: string
}): void {
  if (opts.existingUnitType !== HOLDING_UNIT_TYPE) return
  if (opts.requestedUnitType === undefined || opts.requestedUnitType === opts.existingUnitType) return
  const detail =
    'The Unplaced holding node\'s type cannot be changed. Re-typing it is how it would stop counting as a holding node — the unplaced worklist, the region\'s unplaced count and the rule that keeps it out of chargeback all key on that type, and every teammate sitting on it would silently read as placed.'
  throw createError({
    statusCode: 422,
    statusMessage: 'holding node unit_type cannot be changed',
    data: {
      type: 'https://tokenscope.example.com/errors/unprocessable',
      title: 'Unprocessable',
      status: 422,
      detail,
    },
  })
}

export interface AssertOrgUnitInRegionOpts {
  orgUnitId: string
  regionId: string
  mustBeActive: boolean
  mustBeCostOwning?: boolean
  statusMessage?: string
  data?: Record<string, unknown>
}

export async function assertOrgUnitInRegion(
  tx: PostgresJsDatabase<Record<string, unknown>>,
  opts: AssertOrgUnitInRegionOpts,
): Promise<void> {
  const rows = await tx.execute<{ id: string }>(sql`
    SELECT id::text AS id FROM org_unit
    WHERE id = ${opts.orgUnitId}::uuid
      AND region_id = ${opts.regionId}::uuid
      ${opts.mustBeActive ? sql`AND retired_at IS NULL` : sql``}
      ${opts.mustBeCostOwning ? sql`AND is_cost_owning_unit = TRUE` : sql``}
    LIMIT 1
  `)
  if (![...rows][0]) {
    throw createError({
      statusCode: 422,
      statusMessage: opts.statusMessage ?? 'org_unit_id is not a valid org unit in this region',
      ...(opts.data ? { data: opts.data } : {}),
    })
  }
}
