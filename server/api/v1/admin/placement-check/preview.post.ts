import { defineEventHandler } from 'h3'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { readValidated } from '../../../../utils/validated-body'
import { resolveDirectoryRuleTarget } from '../../../../reconciliation/directory-rule-target'
import { previewPlacementRule } from '../../../../reconciliation/placement-check-read'
import { normalizeMatchValue } from '../../../../../shared/placement/region-attributes'
import { DirectoryRegionRuleBody } from '../../../../../shared/schemas/directory-region-rule'
import type { PlacementRulePreviewResponse } from '../../../../../shared/placement/placement-check'

export default defineEventHandler(async (event): Promise<PlacementRulePreviewResponse> => {
  await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const body = await readValidated(event, DirectoryRegionRuleBody)
  return withRequestRls(event, async (tx) => {
    const target = await resolveDirectoryRuleTarget(tx, body)
    return previewPlacementRule(tx, {
      attribute: body.attribute,
      matchMode: body.match_mode,
      value: normalizeMatchValue(body.match_value),
      target: { regionId: target.regionId, orgUnitId: target.orgUnitId },
    })
  })
})
