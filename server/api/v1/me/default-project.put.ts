import { defineEventHandler } from 'h3'
import { requireAuth } from '../../../auth/rbac'
import { assertSameOrigin } from '../../../auth/csrf'
import { readValidated } from '../../../utils/validated-body'
import { assignmentCtx, requireAssignmentsOn, withAssignmentWrite } from '../../../assignments/http'
import { setDefaultProject } from '../../../assignments/service'
import { DefaultProjectBody } from '../../../../shared/schemas/usage-assignment'

export default defineEventHandler(async (event) => {
  await requireAssignmentsOn(event)
  const session = await requireAuth(event)
  assertSameOrigin(event)
  const body = await readValidated(event, DefaultProjectBody)
  const ctx = assignmentCtx(event)
  return await withAssignmentWrite(event, (tx) => setDefaultProject(tx, session, body, ctx))
})
