import { defineEventHandler } from 'h3'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { requestClock } from '../../../../utils/request-clock'
import { loadOrgTree } from '../../../../reconciliation/org-setup-read'
import type { OrgTreeResponse } from '../../../../../shared/org-setup/contract'

export default defineEventHandler(async (event): Promise<OrgTreeResponse> => {
  await requireRole(event, 'platform-admin')
  const { today, now } = requestClock(event)
  return withRequestRls(event, (tx) => loadOrgTree(tx, { today, now }), { isolationLevel: 'repeatable read' })
})
