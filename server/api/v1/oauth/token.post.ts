import {
  defineEventHandler,
  readValidatedBody,
  setResponseHeaders,
  setResponseStatus,
  type H3Event,
} from 'h3'
import { consola } from 'consola'
import {
  validateClientCredentials,
  consumeAuthCode,
  markAuthCodeTokenIssued,
  validatePkce,
  issueTokens,
  refreshAccessToken,
  getClient,
  OAuthError,
} from '../../../auth/oauth'
import { recordAuditEvent } from '../../../db/audit'
import { getDb } from '../../../db'
import { tokenRequestSchema, type TokenRequestBody } from '../../../../shared/schemas/oauth'

function err(event: H3Event, status: number, code: string, detail: string) {
  setResponseStatus(event, status)
  return { error: code, error_description: detail }
}

// why(rls): no request lane: the token or code lookup is what discovers the teammate, so oauth_token is an RLS bootstrap table.
export default defineEventHandler(async (event) => {
  setResponseHeaders(event, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
  })

  let body: TokenRequestBody
  try {
    body = await readValidatedBody(event, (d) => tokenRequestSchema.parse(d))
  } catch (e) {
    return err(event, 400, 'invalid_request', e instanceof Error ? e.message : 'Invalid token request')
  }

  const db = getDb()

  const internalEmitClient = await getClient(db, body.client_id)
  const isEmitClient = internalEmitClient?.internal === true

  // why(security): the public emit client is accepted by client_id alone for the refresh grant only; never for authorization_code.
  if (isEmitClient) {
    if (body.grant_type !== 'refresh_token') {
      return err(event, 400, 'unauthorized_client', 'The emit client only supports the refresh_token grant')
    }
  } else {
    if (!body.client_secret) {
      return err(event, 401, 'invalid_client', 'client_secret is required')
    }
    const client = await validateClientCredentials(db, body.client_id, body.client_secret)
    if (!client) {
      return err(event, 401, 'invalid_client', 'Invalid client credentials')
    }
  }

  try {
    if (body.grant_type === 'authorization_code') {
      return await handleAuthorizationCode(event, db, body)
    }
    if (body.grant_type === 'refresh_token') {
      return await handleRefreshToken(event, db, body)
    }
    return err(
      event,
      400,
      'unsupported_grant_type',
      'Only authorization_code and refresh_token grant types are supported',
    )
  } catch (e) {
    if (e instanceof OAuthError) {
      return err(event, 400, e.code, e.message)
    }
    consola.error('[oauth:token] exchange failed', e instanceof Error ? e.message : e)
    return err(event, 500, 'server_error', 'Token exchange failed. Please try again.')
  }
})

async function handleAuthorizationCode(
  event: H3Event,
  db: ReturnType<typeof getDb>,
  body: TokenRequestBody,
) {
  if (!body.code) {
    return err(event, 400, 'invalid_request', 'code is required for authorization_code grant')
  }
  if (!body.code_verifier) {
    return err(event, 400, 'invalid_request', 'code_verifier is required (PKCE)')
  }

  return await db.transaction(async (tx) => {
    const authCode = await consumeAuthCode(tx as never, body.code!)
    if (!authCode) {
      return err(event, 400, 'invalid_grant', 'Authorization code is invalid, expired, or already used')
    }

    // why(security): a code is only exchangeable by the client it was issued to, which blocks cross-client code theft.
    if (authCode.clientId !== body.client_id) {
      consola.warn('[oauth:token] auth code client mismatch', {
        expected: authCode.clientId,
        received: body.client_id,
      })
      return err(event, 400, 'invalid_grant', 'Authorization code was not issued to this client')
    }

    if (!body.redirect_uri || body.redirect_uri !== authCode.redirectUri) {
      return err(
        event,
        400,
        'invalid_grant',
        'redirect_uri is required and must match the one used during authorization',
      )
    }

    if (!validatePkce(body.code_verifier!, authCode.codeChallenge, authCode.codeChallengeMethod)) {
      consola.warn('[oauth:token] PKCE validation failed', {
        clientId: body.client_id,
        teammateId: authCode.teammateId,
      })
      return err(event, 400, 'invalid_grant', 'PKCE code_verifier validation failed')
    }

    const tokens = await issueTokens(tx as never, {
      teammateId: authCode.teammateId,
      clientId: body.client_id,
      scope: authCode.scope,
    })
    await markAuthCodeTokenIssued(tx as never, authCode.id)

    await recordAuditEvent(tx as never, {
      eventType: 'oauth_token_issue',
      actorTeammateId: authCode.teammateId,
      actorSystem: 'oauth',
      subjectKind: 'oauth_client',
      payload: { client_id: body.client_id, grant_type: 'authorization_code', scope: authCode.scope },
    })

    return tokens
  })
}

async function handleRefreshToken(
  event: H3Event,
  db: ReturnType<typeof getDb>,
  body: TokenRequestBody,
) {
  if (!body.refresh_token) {
    return err(event, 400, 'invalid_request', 'refresh_token is required for refresh_token grant')
  }

  const { teammateId, ...tokens } = await refreshAccessToken(db, body.refresh_token, body.client_id)

  await recordAuditEvent(db, {
    eventType: 'oauth_token_issue',
    actorTeammateId: teammateId,
    actorSystem: 'oauth',
    subjectKind: 'oauth_client',
    payload: { client_id: body.client_id, grant_type: 'refresh_token', scope: tokens.scope },
  })

  return tokens
}
