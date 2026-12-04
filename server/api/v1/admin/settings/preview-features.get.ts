import { defineEventHandler } from 'h3'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { offeredPreviews, requirePreviewsOffered, storedPreviewRow } from '../../../../db/preview-features'
import { ALL_OFF } from '../../../../../shared/preview-features'
import { placementCounts } from '../../../../assignments/switch'

export default defineEventHandler(async (event) => {
  requirePreviewsOffered()
  await requireRole(event, 'platform-admin')
  const offered = offeredPreviews()
  return await withRequestRls(event, async (tx) => {
    const row = await storedPreviewRow(tx)
    const stored = row?.switches ?? ALL_OFF
    return {
      switches: offered.map((key) => ({ key, on: stored[key] })),
      ...(offered.includes('ai-budget') ? { placements: await placementCounts(tx) } : {}),
      updated_by: row?.updatedBy ?? null,
      updated_at: row?.updatedAt ?? null,
    }
  })
})
