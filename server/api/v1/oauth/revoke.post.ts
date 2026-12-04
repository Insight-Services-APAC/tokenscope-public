import { defineEventHandler, readValidatedBody, setResponseHeaders, setResponseStatus, type H3Event } from 'h3'
import { consola } from 'consola'
import { validateClientCredentials, revokeOAuthToken } from '../../../auth/oauth'
import { recordAuditEvent } from '../../../db/audit'
import { getDb } from '../../../db'
import { revokeRequestSchema, type RevokeRequestBody } from '../../../../shared/schemas/oauth'

function err(event: H3Event, status: number, code: string, detail: string) {
  setResponseStatus(event, status)
  return { error: code, error_description: detail }
}

export default defineEventHandler(async (event) => {
  setResponseHeaders(event, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
  })

  let body: RevokeRequestBody
  try {
    body = await readValidatedBody(event, (d) => revokeRequestSchema.parse(d))
  } catch (e) {
    return err(event, 400, 'invalid_request', e instanceof Error ? e.message : 'Invalid revoke request')
  }

  const db = getDb()
  const client = await validateClientCredentials(db, body.client_id, body.client_secret)
  if (!client) {
    return err(event, 401, 'invalid_client', 'Invalid client credentials')
  }

  try {
    const revoked = await revokeOAuthToken(db, body.token, body.client_id)
    if (!revoked) return {}
    await recordAuditEvent(db, {
      eventType: 'oauth_token_revoke',
      actorTeammateId: revoked.teammateId,
      actorSystem: 'oauth',
      subjectKind: 'oauth_client',
      payload: { client_id: body.client_id, token_type_hint: body.token_type_hint ?? null },
    })
  } catch (e) {
    // why(security): always 200 per RFC 7009; an error must not let a caller tell valid tokens from invalid ones.
    consola.warn('[oauth:revoke] suppressed error (RFC 7009)', e instanceof Error ? e.message : e)
  }

  return {}
})
