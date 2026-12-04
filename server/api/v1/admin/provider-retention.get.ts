import { defineEventHandler } from 'h3'
import { requireRole } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { providerRetentionStatus } from '../../../workers/archive-provider-lane'

export default defineEventHandler(async (event) => {
  // why(rbac): the provider lane spans every region with no region column, so a region admin must not read its retention state.
  await requireRole(event, 'platform-admin')
  return withRequestRls(event, (tx) => providerRetentionStatus(tx))
})
