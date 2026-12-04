import { defineEventHandler, setResponseStatus } from 'h3'
import { requireAuth } from '../../../auth/rbac'
import { assertSameOrigin } from '../../../auth/csrf'
import { readValidated } from '../../../utils/validated-body'
import { assignmentCtx, requireAssignmentsOn, withAssignmentWrite } from '../../../assignments/http'
import { createAssignment } from '../../../assignments/service'
import { AssignmentBody } from '../../../../shared/schemas/usage-assignment'

export default defineEventHandler(async (event) => {
  await requireAssignmentsOn(event)
  const session = await requireAuth(event)
  assertSameOrigin(event)
  const body = await readValidated(event, AssignmentBody)
  const ctx = assignmentCtx(event)
  const out = await withAssignmentWrite(event, (tx) => createAssignment(tx, session, body, ctx))
  setResponseStatus(event, 201)
  return out
})
