import { defineEventHandler } from 'h3'
import { requireAuth } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { requireUuidParam } from '../../../../utils/require-uuid-param'
import { assignmentCtx, peopleGrant, requireAssignmentsOn } from '../../../../assignments/http'
import { previewStored } from '../../../../assignments/preview'

export default defineEventHandler(async (event) => {
  await requireAssignmentsOn(event)
  const session = await requireAuth(event)
  assertSameOrigin(event)
  const id = requireUuidParam(event, 'id', 'assignment id')
  const ctx = assignmentCtx(event)
  return await withRequestRls(event, async (tx) =>
    previewStored(tx, session, id, ctx, await peopleGrant(event, tx, session)),
  )
})
