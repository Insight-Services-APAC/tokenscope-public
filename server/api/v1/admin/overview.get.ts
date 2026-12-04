import { defineEventHandler } from 'h3'
import { requireRole } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { requestClock } from '../../../utils/request-clock'
import { loadAdminOverview } from '../../../admin/overview'

// why(rbac): one read for the whole Overview, scoped in SQL by the session's region (RLS does not run for this connection).
export default defineEventHandler(async (event) => {
  const session = await requireRole(event, 'admin')
  const clock = requestClock(event)
  return withRequestRls(
    event,
    (tx) => loadAdminOverview(tx, { role: session.role, regionId: session.regionId }, clock),
    { isolationLevel: 'repeatable read' },
  )
})
