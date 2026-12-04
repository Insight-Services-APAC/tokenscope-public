import { createError, getRouterParam, getHeader } from 'h3'
import { readValidated } from '../../../../utils/validated-body'
import { sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole, requireRegionScope } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { assertHoldingNodeNotCostOwning, assertHoldingNodeTypeImmutable } from '../../../../db/org-units'
import {
  ORG_UNIT_CODE_MAX,
  ORG_UNIT_CODE_MIN,
  ORG_UNIT_CODE_PATTERN,
  RESERVED_ORG_UNIT_CODE,
  deriveLabel,
  isHoldingUnit,
  isRegionDefaultUnit,
  lockRegionUnitPaths,
  orgUnitProblem as problem,
} from '../../../../db/org-unit-create'
import { defineDecisionWritingHandler } from '../../../../reconciliation/open-decisions-refresh'
import { clientAddress } from '../../../../utils/client-address'

const FINANCE_CODE_MAX = 64

const Body = z
  .object({
    display_name: z.string().min(1).max(200).optional(),
    unit_type: z.string().min(1).max(40).optional(),
    is_cost_owning_unit: z.boolean().optional(),
    finance_code: z.string().trim().max(FINANCE_CODE_MAX).nullable().optional(),
    code: z.string().min(ORG_UNIT_CODE_MIN).max(ORG_UNIT_CODE_MAX).regex(ORG_UNIT_CODE_PATTERN, 'invalid org unit code').optional(),
  })
  .refine(
    (b) => b.display_name !== undefined || b.unit_type !== undefined || b.is_cost_owning_unit !== undefined || b.code !== undefined || b.finance_code !== undefined,
    { message: 'At least one field must be provided' },
  )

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
    const existingRows = await tx.execute<{
      id: string
      region_id: string
      parent_id: string | null
      path: string
      code: string
      display_name: string
      unit_type: string
      is_cost_owning_unit: boolean
      finance_code: string | null
    }>(sql`
      SELECT id::text AS id, region_id::text AS region_id, parent_id::text AS parent_id, path::text AS path,
             code, display_name, unit_type, is_cost_owning_unit, finance_code
      FROM org_unit WHERE id = ${unitId}::uuid LIMIT 1
    `)
    const existing = [...existingRows][0]
    if (!existing) throw createError({ statusCode: 404, statusMessage: 'Org unit not found' })

    await requireRegionScope(event, existing.region_id)

    assertHoldingNodeTypeImmutable({
      existingUnitType: existing.unit_type,
      requestedUnitType: body.unit_type,
    })
    assertHoldingNodeNotCostOwning({
      unitType: body.unit_type ?? existing.unit_type,
      isCostOwningUnit: body.is_cost_owning_unit ?? existing.is_cost_owning_unit,
    })

    const recode = body.code !== undefined && body.code !== existing.code ? body.code : null
    let newPath: string | null = null
    if (recode !== null) {
      await lockRegionUnitPaths(tx, existing.region_id)
      const [fresh] = [...await tx.execute<{ path: string }>(sql`
        SELECT path::text AS path FROM org_unit WHERE id = ${existing.id}::uuid`)]
      existing.path = fresh!.path
      if (isRegionDefaultUnit(existing) || isHoldingUnit(existing)) {
        throw problem(422, 'this unit\'s code cannot be changed', 'The region\'s default unit and its Unplaced holding node keep their codes.')
      }
      if (recode === RESERVED_ORG_UNIT_CODE) {
        throw problem(409, `Org unit code '${recode}' is reserved`, `The code '${recode}' is reserved for a region's root org unit.`)
      }
      const [dupe] = [...await tx.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM org_unit
        WHERE region_id = ${existing.region_id}::uuid AND code = ${recode} LIMIT 1`)]
      if (dupe) {
        throw problem(409, `Org unit code '${recode}' already exists in this region`, `An org unit with code '${recode}' already exists in this region.`)
      }
      const labels = existing.path.split('.')
      labels[labels.length - 1] = deriveLabel(recode)
      newPath = labels.join('.')
      const [collision] = [...await tx.execute<{ code: string }>(sql`
        SELECT code FROM org_unit
        WHERE region_id = ${existing.region_id}::uuid AND path <@ ${newPath}::ltree
          AND NOT path <@ ${existing.path}::ltree
        LIMIT 1`)]
      if (collision) {
        throw problem(
          409,
          `Org unit path '${newPath}' already exists in this region`,
          `The code '${recode}' derives LTREE path '${newPath}', which unit '${collision.code}' already holds in this region (retired units count). Choose a code that yields a distinct label.`,
        )
      }
      await tx.execute(sql`
        UPDATE org_unit
        SET path = CASE WHEN id = ${existing.id}::uuid THEN ${newPath}::ltree
                        ELSE ${newPath}::ltree || subpath(path, nlevel(${existing.path}::ltree)) END
        WHERE region_id = ${existing.region_id}::uuid AND path <@ ${existing.path}::ltree`)
    }

    const financeCode = body.finance_code === undefined ? undefined : body.finance_code === null || body.finance_code === '' ? null : body.finance_code
    const sets: SQL[] = []
    if (financeCode !== undefined) sets.push(sql`finance_code = ${financeCode}`)
    if (recode !== null) sets.push(sql`code = ${recode}`)
    if (body.display_name !== undefined) sets.push(sql`display_name = ${body.display_name}`)
    if (body.unit_type !== undefined) sets.push(sql`unit_type = ${body.unit_type}`)
    if (body.is_cost_owning_unit !== undefined) sets.push(sql`is_cost_owning_unit = ${body.is_cost_owning_unit}`)

    const updatedRows = await tx.execute<{
      id: string
      code: string
      display_name: string
      unit_type: string
      is_cost_owning_unit: boolean
      finance_code: string | null
    }>(sql`
      UPDATE org_unit
      SET ${sql.join(sets, sql`, `)}
      WHERE id = ${unitId}::uuid
      RETURNING id::text AS id, code, display_name, unit_type, is_cost_owning_unit, finance_code
    `)
    const updated = [...updatedRows][0]
    if (!updated) throw createError({ statusCode: 500, statusMessage: 'org unit update returned no row' })

    await recordAuditEvent(tx, {
      eventType: 'org-unit-updated',
      actorTeammateId: caller.teammateId,
      actorSystem: 'admin-ui',
      subjectKind: 'org-unit',
      subjectId: updated.id,
      payload: {
        code: updated.code,
        region_id: existing.region_id,
        changes: {
          ...(body.display_name !== undefined
            ? { display_name: { from: existing.display_name, to: updated.display_name } }
            : {}),
          ...(body.unit_type !== undefined
            ? { unit_type: { from: existing.unit_type, to: updated.unit_type } }
            : {}),
          ...(body.is_cost_owning_unit !== undefined
            ? { is_cost_owning_unit: { from: existing.is_cost_owning_unit, to: updated.is_cost_owning_unit } }
            : {}),
          ...(financeCode !== undefined && financeCode !== existing.finance_code
            ? { finance_code: { from: existing.finance_code, to: updated.finance_code } }
            : {}),
          ...(recode !== null
            ? { code: { from: existing.code, to: updated.code }, path: { from: existing.path, to: newPath } }
            : {}),
        },
      },
      ipAddress: ip,
      userAgent: ua,
    })

    return {
      id: updated.id,
      code: updated.code,
      display_name: updated.display_name,
      unit_type: updated.unit_type,
      is_cost_owning_unit: updated.is_cost_owning_unit,
      finance_code: updated.finance_code,
    }
  })
})
