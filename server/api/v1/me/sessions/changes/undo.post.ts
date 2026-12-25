import { defineEventHandler, readValidatedBody } from 'h3'
import { SessionUndoBody, type SessionChangesResponse } from '../../../../../../shared/schemas/my-month'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { requireAuth } from '../../../../../auth/rbac'
import { withRequestRls } from '../../../../../db/request-rls'
import { undoSessionChanges } from '../../../../../usage/my-session-changes'
import { requestClock } from '../../../../../utils/request-clock'

export default defineEventHandler(async (event): Promise<SessionChangesResponse> => {
  assertSameOrigin(event)
  const session = await requireAuth(event)
  const body = await readValidatedBody(event, (d) => SessionUndoBody.parse(d))
  return await withRequestRls(event, (tx) => undoSessionChanges(tx, session.teammateId, body.items, requestClock(event)))
})
