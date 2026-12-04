import { defineEventHandler } from 'h3'
import { requireAuth } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { readValidated } from '../../../../utils/validated-body'
import { requireUuidParam } from '../../../../utils/require-uuid-param'
import { assignmentCtx, requireAssignmentsOn, withAssignmentWrite } from '../../../../assignments/http'
import { updateAssignment } from '../../../../assignments/service'
import { AssignmentUpdateBody } from '../../../../../shared/schemas/usage-assignment'

export default defineEventHandler(async (event) => {
  await requireAssignmentsOn(event)
  const session = await requireAuth(event)
  assertSameOrigin(event)
  const id = requireUuidParam(event, 'id', 'assignment id')
  const { version, ...body } = await readValidated(event, AssignmentUpdateBody)
  const ctx = assignmentCtx(event)
  return await withAssignmentWrite(event, (tx) => updateAssignment(tx, session, id, body, version, ctx))
})
