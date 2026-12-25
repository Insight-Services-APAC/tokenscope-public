import { createError, getHeader, type H3Event } from 'h3'
import { requireAuth, requireRole } from '../auth/rbac'
import { assertSameOrigin } from '../auth/csrf'
import { clientAddress } from '../utils/client-address'
import type { Session } from '../utils/auth'

export function refusal(status: 400 | 403 | 404 | 429, title: string, detail: string) {
  return createError({
    statusCode: status,
    statusMessage: title,
    data: { type: 'https://tokenscope.example.com/errors/feedback', title, status, detail },
  })
}

export const notFound = () => refusal(404, 'Not Found', 'This feedback is not there any more.')

export async function requireSender(event: H3Event): Promise<Session> {
  const session = await requireAuth(event)
  assertSameOrigin(event)
  // why(security): nothing is sent, read or deleted in the name of somebody who is only being acted as.
  if (session.impersonatorOid) throw refusal(403, 'Forbidden', 'Feedback is not taken while you act as somebody else.')
  return session
}

export async function requireFeedbackAdmin(event: H3Event): Promise<Session> {
  const session = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  return session
}

export function askedFrom(event: H3Event): { ipAddress: string | null; userAgent: string | null } {
  return { ipAddress: clientAddress(event) ?? null, userAgent: getHeader(event, 'user-agent') ?? null }
}
