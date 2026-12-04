import { createError, getRouterParam, getHeader } from 'h3'
import { readValidated } from '../../../../../utils/validated-body'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole, requireRegionScope } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../db/audit'
import { isAtOrUnderHoldingNode, isHoldingUnit, isRegionDefaultUnit, lockRegionUnitPaths } from '../../../../../db/org-unit-create'
import { defineDecisionWritingHandler } from '../../../../../reconciliation/open-decisions-refresh'
import { clientAddress } from '../../../../../utils/client-address'

const Body = z.object({
  new_parent_id: z.string().uuid().nullable(),
})

function invalidMove(detail: string) {
  return createError({ statusCode: 400, statusMessage: 'Invalid move', data: { type: 'https://tokenscope.example.com/errors/validation', title: 'Invalid move', status: 400, detail } })
}

export default defineDecisionWritingHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)

  const idParse = z.string().uuid().safeParse(getRouterParam(event, 'id'))
  if (!idParse.success) throw createError({ statusCode: 400, statusMessage: 'Invalid org unit id' })
  const unitId = idParse.data
  const body = await readValidated(event, Body)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const [unit] = [...await tx.execute<{ id: string; region_id: string; path: string; code: string; parent_id: string | null; unit_type: string }>(sql`
      SELECT ou.id::text AS id, ou.region_id::text AS region_id,
             ou.path::text AS path, ou.code, ou.parent_id::text AS parent_id, ou.unit_type
      FROM org_unit ou
      WHERE ou.id = ${unitId}::uuid AND ou.retired_at IS NULL LIMIT 1`)]
    if (!unit) throw createError({ statusCode: 404, statusMessage: 'Org unit not found (or retired)' })

    await requireRegionScope(event, unit.region_id)

    await lockRegionUnitPaths(tx, unit.region_id)
    const [fresh] = [...await tx.execute<{ path: string; parent_id: string | null }>(sql`
      SELECT path::text AS path, parent_id::text AS parent_id FROM org_unit WHERE id = ${unit.id}::uuid`)]
    unit.path = fresh!.path
    unit.parent_id = fresh!.parent_id

    if (isRegionDefaultUnit(unit)) throw invalidMove("the region's default unit cannot be moved")
    if (isHoldingUnit(unit)) throw invalidMove('the Unplaced holding node cannot be moved')
    if (body.new_parent_id === null) {
      throw invalidMove("a unit cannot be moved to the top level of its region; move it under the region's default unit instead")
    }

    const [parent] = [...await tx.execute<{ id: string; region_id: string; path: string }>(sql`
      SELECT id::text AS id, region_id::text AS region_id, path::text AS path
      FROM org_unit WHERE id = ${body.new_parent_id}::uuid AND retired_at IS NULL LIMIT 1`)]
    if (!parent) throw createError({ statusCode: 404, statusMessage: 'New parent not found (or retired)' })
    if (parent.region_id !== unit.region_id) {
      throw invalidMove('cross-region moves are not supported — the new parent must be in the same region as the unit')
    }
    const [cyc] = [...await tx.execute<{ bad: boolean }>(sql`SELECT (${parent.path}::ltree <@ ${unit.path}::ltree) AS bad`)]
    if (cyc?.bad) throw invalidMove('cannot move a unit under itself or one of its own descendants')
    if (await isAtOrUnderHoldingNode(tx, unit.region_id, parent.path)) {
      throw invalidMove('nothing can be moved under the Unplaced holding node')
    }
    const newParentId = parent.id
    const newParentPath = parent.path

    if (newParentId === unit.parent_id) {
      return { id: unit.id, code: unit.code, path: unit.path, parent_id: unit.parent_id, moved: false }
    }

    const [collision] = [...await tx.execute<{ id: string; code: string }>(sql`
      SELECT id::text AS id, code FROM org_unit
      WHERE region_id = ${unit.region_id}::uuid AND id <> ${unit.id}::uuid
        AND path = (${newParentPath}::ltree || subpath(${unit.path}::ltree, nlevel(${unit.path}::ltree) - 1))
      LIMIT 1`)]
    if (collision) {
      throw createError({ statusCode: 409, statusMessage: 'Move conflict', data: { type: 'https://tokenscope.example.com/errors/conflict', title: 'Move conflict', status: 409, detail: `the new parent already has a unit at that position (code '${collision.code}') — two codes that normalise to the same path cannot coexist` } })
    }

    await tx.execute(sql`
      UPDATE org_unit
      SET path = (${newParentPath}::ltree || subpath(path, nlevel(${unit.path}::ltree) - 1)),
          parent_id = CASE WHEN id = ${unit.id}::uuid THEN ${newParentId}::uuid ELSE parent_id END
      WHERE region_id = ${unit.region_id}::uuid AND path <@ ${unit.path}::ltree`)

    const [moved] = [...await tx.execute<{ path: string }>(sql`SELECT path::text AS path FROM org_unit WHERE id = ${unit.id}::uuid`)]

    await recordAuditEvent(tx, {
      eventType: 'org-unit-moved',
      actorTeammateId: caller.teammateId,
      actorSystem: 'admin-ui',
      subjectKind: 'org-unit',
      subjectId: unit.id,
      payload: {
        code: unit.code,
        region_id: unit.region_id,
        from: { parent_id: unit.parent_id, path: unit.path },
        to: { parent_id: newParentId, path: moved?.path ?? null },
      },
      ipAddress: ip,
      userAgent: ua,
    })

    return { id: unit.id, code: unit.code, path: moved?.path ?? null, parent_id: newParentId, moved: true }
  })
})
