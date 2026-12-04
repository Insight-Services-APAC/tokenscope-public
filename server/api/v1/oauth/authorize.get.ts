import {
  defineEventHandler,
  getValidatedQuery,
  getRequestURL,
  getRequestHeader,
  sendRedirect,
  setResponseHeaders,
  setResponseStatus,
  type H3Event,
} from 'h3'
import { consola } from 'consola'
import { tryAuth } from '../../../utils/auth'
import { getClient, computeGrantedScopes } from '../../../auth/oauth'
import { withRequestRls } from '../../../db/request-rls'
import { authorizeQuerySchema } from '../../../../shared/schemas/oauth'

function oauthJsonError(event: H3Event, code: string, detail: string, status = 400) {
  setResponseHeaders(event, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  setResponseStatus(event, status)
  return { error: code, error_description: detail }
}

function wantsJson(event: H3Event): boolean {
  return (getRequestHeader(event, 'accept') || '').includes('application/json')
}

export default defineEventHandler(async (event) => {
  let q
  try {
    q = await getValidatedQuery(event, (d) => authorizeQuerySchema.parse(d))
  } catch (err) {
    const detail =
      err instanceof Error ? err.message : 'Invalid authorization request parameters'
    return oauthJsonError(event, 'invalid_request', detail)
  }

  if (q.response_type && q.response_type !== 'code') {
    return oauthJsonError(event, 'unsupported_response_type', 'Only response_type=code is supported')
  }

  const session = await tryAuth(event)
  if (!session) {
    if (wantsJson(event)) {
      return oauthJsonError(event, 'login_required', 'Sign in required', 401)
    }
    const returnTo = getRequestURL(event).pathname + getRequestURL(event).search
    const loginUrl = `/auth/entra/login?callbackRedirectUrl=${encodeURIComponent(returnTo)}`
    return sendRedirect(event, loginUrl, 302)
  }

  const client = await withRequestRls(event, (tx) => getClient(tx, q.client_id))
  if (!client) {
    return oauthJsonError(event, 'invalid_client', 'Unknown client_id')
  }
  // why(security): the redirect_uri must match a registered one before the browser is redirected anywhere.
  if (!client.redirectUris.includes(q.redirect_uri)) {
    return oauthJsonError(
      event,
      'invalid_request',
      'redirect_uri does not match any registered redirect URIs',
    )
  }

  if (wantsJson(event)) {
    setResponseHeaders(event, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    return {
      client_name: client.clientName,
      redirect_host: new URL(q.redirect_uri).host,
      granted_scopes: computeGrantedScopes(q.scope),
    }
  }

  consola.info('[oauth:authorize] handoff to consent page', {
    clientId: client.clientId,
    teammateId: session.teammateId,
  })
  return sendRedirect(event, `/oauth/authorize${getRequestURL(event).search}`, 302)
})
