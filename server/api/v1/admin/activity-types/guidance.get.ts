import { defineEventHandler } from 'h3'
import { z } from 'zod'
import { getValidated } from '../../../../utils/validated-body'
import { requireRole, requireRegionScope } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { assertRegionExists, readTaggingGuidance, TAGGING_GUIDANCE_MAX } from '../../../../usage/tagging-guidance'

const Query = z.object({
  region_id: z.string().uuid().optional(),
})

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  const query = await getValidated(event, Query)

  // why(rbac): a region admin is forced to their own region so a stray query param cannot widen the view.
  const regionId = caller.role === 'admin' ? caller.regionId : (query.region_id ?? caller.regionId)
  await requireRegionScope(event, regionId)

  const body = await withRequestRls(event, async (tx) => {
    await assertRegionExists(tx, regionId)
    return readTaggingGuidance(tx, regionId)
  })
  return { region_id: regionId, body, max_length: TAGGING_GUIDANCE_MAX }
})
