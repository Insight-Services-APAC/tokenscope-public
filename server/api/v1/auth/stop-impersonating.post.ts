import { createError, defineEventHandler } from 'h3'
import { assertSameOrigin } from '../../../auth/csrf'
import { tryAuth } from '../../../utils/auth'
import { clearPersonaOverrideCookie } from '../../../utils/persona-override-cookie'
import { withRequestRls } from '../../../db/request-rls'
import { recordAuditEvent } from '../../../db/audit'

export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const session = await tryAuth(event)
  if (!session) {
    throw createError({
      statusCode: 401,
      statusMessage: 'Unauthenticated',
      data: {
        type: 'https://tokenscope.example.com/errors/unauthenticated',
        title: 'Unauthenticated',
        status: 401,
        detail: 'Sign in before calling stop-impersonating.',
      },
    })
  }

  if (!session.impersonatorOid || !session.impersonatorEmail) {
    throw createError({
      statusCode: 400,
      statusMessage: 'Not in override mode',
      data: {
        type: 'https://tokenscope.example.com/errors/not-impersonating',
        title: 'Not in override mode',
        status: 400,
        detail: 'The current session is not in persona-override mode; nothing to restore.',
      },
    })
  }

  await withRequestRls(event, (tx) =>
    recordAuditEvent(tx, {
      eventType: 'persona-impersonation-end',
      actorTeammateId: session.teammateId,
      actorSystem: 'stop-impersonating',
      subjectKind: 'teammate',
      subjectId: session.teammateId,
      payload: {
        actualOid: session.impersonatorOid,
        actualEmail: session.impersonatorEmail,
        restoredFromTeammateId: session.teammateId,
        impersonatedAt: session.impersonatedAt ?? null,
      },
    }),
  )

  clearPersonaOverrideCookie(event)

  return { ok: true, landing: '/admin' }
})
