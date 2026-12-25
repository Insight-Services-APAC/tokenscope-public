import { createError, getRouterParam } from 'h3'
import { readValidated } from '../../../../../utils/validated-body'
import { z } from 'zod'
import { requireRole } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { reassignTeammateRegion } from '../../../../../db/reassign-teammate-region'
import { defineDecisionWritingHandler } from '../../../../../reconciliation/open-decisions-refresh'

const Body = z.object({
  region_id: z.string().uuid(),
  org_unit_id: z.string().uuid().optional(),
})

export default defineDecisionWritingHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)

  const id = z.string().uuid().safeParse(getRouterParam(event, 'id'))
  if (!id.success) throw createError({ statusCode: 400, statusMessage: 'Invalid teammate id' })
  const body = await readValidated(event, Body)

  const result = await withRequestRls(event, (tx) =>
    reassignTeammateRegion(tx as never, {
      teammateId: id.data,
      regionId: body.region_id,
      orgUnitId: body.org_unit_id,
      caller: { teammateId: caller.teammateId },
      demoReaders: event.context.sharedDemoReaders,
    }),
  )

  return { ok: true, previousRegionId: result.previousRegionId, newRegionId: result.newRegionId, orgUnitId: result.orgUnitId }
})
