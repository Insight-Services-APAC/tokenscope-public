import { defineEventHandler, readValidatedBody, setResponseHeaders, setResponseStatus } from 'h3'
import { consola } from 'consola'
import { registerClient, noteRegistration, OAuthError } from '../../../auth/oauth'
import { clientAddress, rateLimitAddress } from '../../../utils/client-address'
import { getDb } from '../../../db'
import { registrationRequestSchema } from '../../../../shared/schemas/oauth'

export default defineEventHandler(async (event) => {
  setResponseHeaders(event, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })

  let body
  try {
    body = await readValidatedBody(event, (d) => registrationRequestSchema.parse(d))
  } catch {
    setResponseStatus(event, 400)
    return { error: 'invalid_client_metadata', error_description: 'Invalid registration request' }
  }

  const db = getDb()
  const ip = clientAddress(event)
  try {
    const client = await registerClient(db, {
      clientName: body.client_name,
      redirectUris: body.redirect_uris,
      source: ip ? rateLimitAddress(ip) : 'unknown',
    })

    // why(security): an anonymous caller must not write one audit row per registration; the client row itself records it and this counter shows the rate.
    consola.info('[oauth:register] client registered', { total: noteRegistration() })

    setResponseStatus(event, 201)
    return {
      client_id: client.clientId,
      client_secret: client.clientSecret,
      client_name: client.clientName,
      redirect_uris: client.redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_method: 'client_secret_post',
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_secret_expires_at: client.clientSecretExpiresAt,
    }
  } catch (err) {
    if (err instanceof OAuthError) {
      const status = err.code === 'temporarily_unavailable' ? 429 : 400
      setResponseStatus(event, status)
      return { error: err.code, error_description: err.message }
    }
    consola.error('[oauth:register] failed', err instanceof Error ? err.message : err)
    setResponseStatus(event, 500)
    return { error: 'server_error', error_description: 'Registration failed. Please try again.' }
  }
})
