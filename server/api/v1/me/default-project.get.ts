import { defineEventHandler } from 'h3'
import { requireAuth } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { assignmentCtx, requireAssignmentsOn } from '../../../assignments/http'
import { myDefaults } from '../../../assignments/read'

export default defineEventHandler(async (event) => {
  await requireAssignmentsOn(event)
  const session = await requireAuth(event)
  const ctx = assignmentCtx(event)
  return await withRequestRls(event, (tx) => myDefaults(tx, session.teammateId, ctx))
})
