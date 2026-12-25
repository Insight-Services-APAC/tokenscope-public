import { defineEventHandler, readValidatedBody } from 'h3'
import { SessionChangesBody, type SessionChangesResponse } from '../../../../../../shared/schemas/my-month'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { requireAuth } from '../../../../../auth/rbac'
import { withRequestRls } from '../../../../../db/request-rls'
import { applySessionChanges } from '../../../../../usage/my-session-changes'
import { requestClock } from '../../../../../utils/request-clock'

export default defineEventHandler(async (event): Promise<SessionChangesResponse> => {
  assertSameOrigin(event)
  const session = await requireAuth(event)
  const body = await readValidatedBody(event, (d) => SessionChangesBody.parse(d))
  const clock = requestClock(event)
  return await withRequestRls(event, (tx) =>
    applySessionChanges(tx, session.teammateId, body.items, body.set, clock, { onlyUnset: body.only_unset === true }),
  )
})
