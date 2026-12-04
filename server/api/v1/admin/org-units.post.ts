import { getHeader } from 'h3'
import { readValidated } from '../../../utils/validated-body'
import { z } from 'zod'
import { requireRole, requireRegionScope } from '../../../auth/rbac'
import { assertSameOrigin } from '../../../auth/csrf'
import { withRequestRls } from '../../../db/request-rls'
import {
  ORG_UNIT_CODE_MAX,
  ORG_UNIT_CODE_MIN,
  ORG_UNIT_CODE_PATTERN,
  RESERVED_ORG_UNIT_CODE,
  createOrgUnit,
} from '../../../db/org-unit-create'
import { defineDecisionWritingHandler } from '../../../reconciliation/open-decisions-refresh'
import { clientAddress } from '../../../utils/client-address'

const Body = z.object({
  region_id: z.string().uuid(),
  parent_id: z.string().uuid().nullable().optional(),
  code: z.string().min(ORG_UNIT_CODE_MIN).max(ORG_UNIT_CODE_MAX).regex(ORG_UNIT_CODE_PATTERN, 'invalid org unit code'),
  display_name: z.string().min(1).max(200),
  unit_type: z.string().min(1).max(40),
  is_cost_owning_unit: z.boolean().default(false),
})

export default defineDecisionWritingHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)
  const body = await readValidated(event, Body)
  if (body.code !== RESERVED_ORG_UNIT_CODE) await requireRegionScope(event, body.region_id)

  const ipAddress = clientAddress(event) ?? null
  const userAgent = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const created = await createOrgUnit(
      tx,
      {
        regionId: body.region_id,
        parentId: body.parent_id ?? null,
        code: body.code,
        displayName: body.display_name,
        unitType: body.unit_type,
        isCostOwningUnit: body.is_cost_owning_unit,
      },
      { actorTeammateId: caller.teammateId, ipAddress, userAgent },
    )
    return { id: created.id, code: created.code, path: created.path, is_cost_owning_unit: created.isCostOwningUnit }
  })
})
