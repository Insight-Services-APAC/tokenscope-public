import { defineEventHandler } from 'h3'
import { requireAuth } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { getValidated } from '../../../utils/validated-body'
import { assignmentCtx, requireAssignmentsOn } from '../../../assignments/http'
import { listAssignments } from '../../../assignments/read'
import { AssignmentListQuery } from '../../../../shared/schemas/usage-assignment'

export default defineEventHandler(async (event) => {
  await requireAssignmentsOn(event)
  const session = await requireAuth(event)
  const q = await getValidated(event, AssignmentListQuery)
  const ctx = assignmentCtx(event)
  return await withRequestRls(event, (tx) =>
    listAssignments(tx, session, ctx, {
      view: q.view,
      statuses: q.status,
      projectId: q.projectId,
      limit: q.limit,
      offset: q.offset,
    }),
  )
})
