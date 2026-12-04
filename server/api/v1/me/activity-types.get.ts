import { defineEventHandler } from 'h3'
import { requireAuth } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { getActivityTypes } from '../../../utils/me-queries'

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const activity_types = await withRequestRls(event, async (tx) =>
    getActivityTypes(tx, session.regionId, session.teammateId),
  )
  return { activity_types }
})
