import { defineEventHandler } from 'h3'
import { assertSameOrigin } from '../../../auth/csrf'
import { tryAuth } from '../../../utils/auth'
import { clearPersonaOverrideCookie } from '../../../utils/persona-override-cookie'
import { withRequestRls } from '../../../db/request-rls'
import { recordAuditEvent } from '../../../db/audit'

export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const session = await tryAuth(event)
  clearPersonaOverrideCookie(event)
  if (session) {
    await withRequestRls(event, (tx) =>
      recordAuditEvent(tx, {
        eventType: 'logout',
        actorTeammateId: session.teammateId,
        actorSystem: 'dev-login',
        subjectKind: 'teammate',
        subjectId: session.teammateId,
        payload: {},
      }),
    )
  }
  return { ok: true }
})
