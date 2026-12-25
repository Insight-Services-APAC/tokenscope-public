import { defineEventHandler } from 'h3'
import { requireAuth } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { requireUuidParam } from '../../../../utils/require-uuid-param'
import { assignmentCtx, requireAssignmentsOn } from '../../../../assignments/http'
import { readProjectAssignments } from '../../../../assignments/project-view'

export default defineEventHandler(async (event) => {
  await requireAssignmentsOn(event)
  const session = await requireAuth(event)
  const id = requireUuidParam(event, 'id', 'project id')
  const ctx = assignmentCtx(event)
  return await withRequestRls(event, (tx) => readProjectAssignments(tx, session, id, ctx))
})
