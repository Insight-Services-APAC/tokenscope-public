import {
  defineEventHandler,
  readValidatedBody,
  getRequestHeader,
  sendRedirect,
  setResponseHeaders,
  setResponseStatus,
  type H3Event,
} from 'h3'
import { consola } from 'consola'
import { requireAuth } from '../../../auth/rbac'
import { assertSameOrigin } from '../../../auth/csrf'
import { getClient, issueAuthCode, computeGrantedScopes, INTERACTIVE_GRANTABLE_SCOPES } from '../../../auth/oauth'
import { recordAuditEvent } from '../../../db/audit'
import { withRequestRls } from '../../../db/request-rls'
import { authorizeBodySchema, type AuthorizeResult } from '../../../../shared/schemas/oauth'

function jsonError(event: H3Event, code: string, detail: string, status = 400) {
  setResponseHeaders(event, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  setResponseStatus(event, status)
  return { error: code, error_description: detail }
}
function wantsJson(event: H3Event): boolean {
  return (getRequestHeader(event, 'accept') || '').includes('application/json')
}
type Outcome = AuthorizeResult extends infer R ? (R extends AuthorizeResult ? Omit<R, 'redirect_url'> : never) : never
function redirectResult(event: H3Event, url: string, result: Outcome) {
  if (wantsJson(event)) {
    setResponseHeaders(event, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    const body: AuthorizeResult = { redirect_url: url, ...result }
    return body
  }
  return sendRedirect(event, url, 302)
}

export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const session = await requireAuth(event)

  if (session.impersonatorOid) {
    consola.warn('[oauth:authorize.post] refused — assumed identity', {
      teammateId: session.teammateId,
      impersonatorOid: session.impersonatorOid,
    })
    return jsonError(
      event,
      'access_denied',
      'Authorization cannot be granted while acting as another user. Stop impersonating and sign in as yourself to connect a client.',
      403,
    )
  }

  const body = await readValidatedBody(event, (d) => authorizeBodySchema.parse(d))

  if (body.response_type && body.response_type !== 'code') {
    return jsonError(event, 'unsupported_response_type', 'Only response_type=code is supported')
  }

  const client = await withRequestRls(event, (tx) => getClient(tx, body.client_id))
  if (!client) return jsonError(event, 'invalid_client', 'Unknown client_id')
  // why(security): client and redirect_uri are checked before any redirect, approve or deny, so a crafted deny cannot open-redirect.
  if (!client.redirectUris.includes(body.redirect_uri)) {
    return jsonError(event, 'invalid_request', 'redirect_uri does not match any registered redirect URIs')
  }

  if (body.action === 'deny') {
    const url = new URL(body.redirect_uri)
    url.searchParams.set('error', 'access_denied')
    url.searchParams.set('error_description', 'The user denied the authorization request')
    url.searchParams.set('state', body.state)
    consola.info('[oauth:authorize.post] denied', { clientId: client.clientId, teammateId: session.teammateId })
    return redirectResult(event, url.toString(), { outcome: 'denied' })
  }

  const granted = computeGrantedScopes(body.scope)
  if (granted.length === 0) {
    const url = new URL(body.redirect_uri)
    const description = `At least one valid scope is required (one of: ${INTERACTIVE_GRANTABLE_SCOPES.join(', ')})`
    url.searchParams.set('error', 'invalid_scope')
    url.searchParams.set('error_description', description)
    url.searchParams.set('state', body.state)
    return redirectResult(event, url.toString(), { outcome: 'error', error: 'invalid_scope', error_description: description })
  }

  const code = await withRequestRls(event, async (tx) => {
    const code = await issueAuthCode(tx, {
      clientId: client.clientId,
      teammateId: session.teammateId,
      redirectUri: body.redirect_uri,
      scope: granted.join(' '),
      codeChallenge: body.code_challenge,
      codeChallengeMethod: body.code_challenge_method,
      sessionIssuedAt: session.issuedAt,
    })

    await recordAuditEvent(tx, {
      eventType: 'oauth_authorize',
      actorTeammateId: session.teammateId,
      subjectKind: 'oauth_client',
      payload: { client_id: client.clientId, scope: granted.join(' '), via: 'consent-post' },
    })
    return code
  })
  consola.info('[oauth:authorize.post] code issued', { clientId: client.clientId, teammateId: session.teammateId })

  const url = new URL(body.redirect_uri)
  url.searchParams.set('code', code)
  url.searchParams.set('state', body.state)
  return redirectResult(event, url.toString(), { outcome: 'code', code })
})
