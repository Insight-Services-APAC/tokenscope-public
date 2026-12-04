import { defineEventHandler } from 'h3'
import { requireAuth } from '../../../auth/rbac'
import { assertSameOrigin } from '../../../auth/csrf'
import { withRequestRls } from '../../../db/request-rls'
import { readValidated } from '../../../utils/validated-body'
import { assignmentCtx, peopleGrant, requireAssignmentsOn } from '../../../assignments/http'
import { previewDraft } from '../../../assignments/preview'
import { AssignmentPreviewBody } from '../../../../shared/schemas/usage-assignment'

export default defineEventHandler(async (event) => {
  await requireAssignmentsOn(event)
  const session = await requireAuth(event)
  assertSameOrigin(event)
  const { assignmentId, ...body } = await readValidated(event, AssignmentPreviewBody)
  const ctx = assignmentCtx(event)
  return await withRequestRls(event, async (tx) =>
    previewDraft(tx, session, body, assignmentId, ctx, await peopleGrant(event, tx, session)),
  )
})
