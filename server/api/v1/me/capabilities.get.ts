import { defineEventHandler } from 'h3'
import { requireAuth } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { isActiveProjectManager, pmOwnRegionOnly } from '../../../auth/org-roles'
import { previewSwitches, previewsOffered } from '../../../db/preview-features'
import { onFeatures } from '../../../../shared/preview-features'
import { agentCostOn } from '../../../agent-cost/config'

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  return await withRequestRls(event, async (tx) => {
    const base = {
      can_create_projects: await isActiveProjectManager(tx, session.teammateId),
      pm_own_region_only: await pmOwnRegionOnly(tx),
      region_id: session.regionId,
    }
    const on: string[] = onFeatures(await previewSwitches(tx))
    if (agentCostOn()) on.push('agent-cost')
    return {
      ...base,
      ...(on.length > 0 ? { features: on } : {}),
      ...(session.role === 'platform-admin' && previewsOffered() ? { preview_features_offered: true } : {}),
    }
  })
})
