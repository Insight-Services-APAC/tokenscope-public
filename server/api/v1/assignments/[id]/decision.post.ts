import { defineEventHandler } from 'h3'
import { requireAuth } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { isProjectAdmin } from '../../../../auth/project-authority'
import { readValidated } from '../../../../utils/validated-body'
import { requireUuidParam } from '../../../../utils/require-uuid-param'
import { assignmentCtx, requireAssignmentsOn, withAssignmentWrite } from '../../../../assignments/http'
import { decideAssignment } from '../../../../assignments/service'
import { AssignmentDecisionBody } from '../../../../../shared/schemas/usage-assignment'

export default defineEventHandler(async (event) => {
  await requireAssignmentsOn(event)
  const session = await requireAuth(event)
  assertSameOrigin(event)
  const id = requireUuidParam(event, 'id', 'assignment id')
  const body = await readValidated(event, AssignmentDecisionBody)
  const ctx = assignmentCtx(event)
  const caller = { ...session, isProjectAdmin: (regionId: string) => isProjectAdmin(session, regionId) }
  return await withAssignmentWrite(event, (tx) => decideAssignment(tx, caller, id, body, ctx))
})
