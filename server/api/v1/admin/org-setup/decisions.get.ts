import { defineEventHandler } from 'h3'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { requestClock } from '../../../../utils/request-clock'
import { loadOrgSetupDecisions } from '../../../../reconciliation/org-setup-read'
import type { OrgSetupDecisionsResponse } from '../../../../../shared/org-setup/contract'

export default defineEventHandler(async (event): Promise<OrgSetupDecisionsResponse> => {
  await requireRole(event, 'platform-admin')
  const { today, now } = requestClock(event)
  return withRequestRls(event, (tx) => loadOrgSetupDecisions(tx, { today, now }), { isolationLevel: 'repeatable read' })
})
