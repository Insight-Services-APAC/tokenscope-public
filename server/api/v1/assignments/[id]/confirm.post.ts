import { defineEventHandler } from 'h3'
import { requireAuth } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { requireUuidParam } from '../../../../utils/require-uuid-param'
import { assignmentCtx, requireAssignmentsOn, withAssignmentWrite } from '../../../../assignments/http'
import { confirmAssignment } from '../../../../assignments/service'

export default defineEventHandler(async (event) => {
  await requireAssignmentsOn(event)
  const session = await requireAuth(event)
  assertSameOrigin(event)
  const id = requireUuidParam(event, 'id', 'assignment id')
  const ctx = assignmentCtx(event)
  return await withAssignmentWrite(event, (tx) => confirmAssignment(tx, session, id, ctx))
})
