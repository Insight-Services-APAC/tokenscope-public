// why(provider): RFC 8414 requires the path at the origin root, so this lives under server/routes, not server/api.
import { defineEventHandler, setResponseHeaders } from 'h3'
import { OAUTH_SCOPES } from '../../auth/oauth'
import { getPublicRequestURL } from '../../utils/public-url'

export default defineEventHandler((event) => {
  // why(provider): use the public Front Door origin; the rewritten host would advertise an internal origin that 500s.
  const origin = getPublicRequestURL(event).origin

  setResponseHeaders(event, {
    'Content-Type': 'application/json',
    'Cache-Control': 'public, max-age=3600',
    // why(security): the body varies with the forwarded host and proto, so Vary stops a shared cache serving one caller's origin to another.
    Vary: 'X-Forwarded-Host, X-Forwarded-Proto, Host',
    'Access-Control-Allow-Origin': '*',
  })

  return {
    issuer: origin,
    authorization_endpoint: `${origin}/api/v1/oauth/authorize`,
    token_endpoint: `${origin}/api/v1/oauth/token`,
    registration_endpoint: `${origin}/api/v1/oauth/register`,
    revocation_endpoint: `${origin}/api/v1/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['client_secret_post'],
    scopes_supported: [...OAUTH_SCOPES],
  }
})
