import { z } from 'zod'

const PKCE_CHARSET_REGEX = /^[\w\-.~]+$/
const PKCE_VERIFIER_MIN = 43
const PKCE_VERIFIER_MAX = 128
const PKCE_CHALLENGE_LEN = 43

export const pkceCodeVerifierSchema = z
  .string()
  .min(PKCE_VERIFIER_MIN, {
    message: `code_verifier must be at least ${PKCE_VERIFIER_MIN} chars (RFC 7636 §4.1)`,
  })
  .max(PKCE_VERIFIER_MAX, {
    message: `code_verifier must be at most ${PKCE_VERIFIER_MAX} chars (RFC 7636 §4.1)`,
  })
  .regex(PKCE_CHARSET_REGEX, {
    message: 'code_verifier must use unreserved URL charset [A-Za-z0-9-._~] (RFC 7636 §4.1)',
  })

export const pkceCodeChallengeSchema = z
  .string()
  .length(PKCE_CHALLENGE_LEN, {
    message: `code_challenge must be exactly ${PKCE_CHALLENGE_LEN} chars (base64url SHA-256, RFC 7636 §4.2)`,
  })
  .regex(PKCE_CHARSET_REGEX, {
    message: 'code_challenge must use unreserved URL charset [A-Za-z0-9-._~]',
  })

export const pkceCodeChallengeMethodSchema = z.enum(['S256'], {
  message: 'code_challenge_method must be S256 (plain is forbidden)',
})

// why(security): client_name admits letters, numbers, punctuation, spaces and symbols of any script; control and format characters (bidi overrides, zero-width) are refused.
export const CLIENT_NAME_MAX_LEN = 128
export const MAX_REDIRECT_URIS = 8
export const REDIRECT_URI_MAX_LEN = 512

// why(security): every anonymous OAuth string and array is bounded; real values are far shorter (ids 36, tokens 43, secrets 64, state about 43).
export const OAUTH_SHORT_FIELD_MAX = 64
export const OAUTH_CREDENTIAL_MAX = 512
export const OAUTH_SCOPE_MAX = 1024
export const OAUTH_STATE_MAX = 1024
export const OAUTH_LIST_MAX = 16

const CLIENT_NAME_SAFE_CATEGORIES = '\\p{L}\\p{N}\\p{P}\\p{Zs}\\p{S}'
const CLIENT_NAME_SAFE_REGEX = new RegExp(`^[${CLIENT_NAME_SAFE_CATEGORIES}]*$`, 'u')
const CLIENT_NAME_UNSAFE_REGEX_G = new RegExp(`[^${CLIENT_NAME_SAFE_CATEGORIES}]`, 'gu')

export const clientNameSchema = z
  .string()
  .max(CLIENT_NAME_MAX_LEN, { message: `client_name must be at most ${CLIENT_NAME_MAX_LEN} characters` })
  .regex(CLIENT_NAME_SAFE_REGEX, {
    message: 'client_name must not contain control characters or bidi override/isolate characters',
  })
  .optional()

export function sanitizeClientNameForDisplay(name: string): string {
  const stripped = name.replace(CLIENT_NAME_UNSAFE_REGEX_G, '').trim()
  return stripped.length > CLIENT_NAME_MAX_LEN
    ? stripped.slice(0, CLIENT_NAME_MAX_LEN) + '…'
    : stripped
}

// why(security): loopback http only; a javascript: URL passes z.string().url().
const loopbackHttp = z
  .string()
  .max(REDIRECT_URI_MAX_LEN, { message: `redirect_uri must be at most ${REDIRECT_URI_MAX_LEN} characters` })
  .url()
  .refine(
    (url) => {
      try {
        const u = new URL(url)
        return (
          u.protocol === 'http:' &&
          /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(u.hostname)
        )
      } catch {
        return false
      }
    },
    {
      message:
        'redirect_uri must use loopback http:// (localhost / 127.0.0.0/8 / ::1) per RFC 8252. javascript:, data:, file:, and non-loopback schemes are rejected.',
    },
  )

export const authorizeQuerySchema = z.object({
  response_type: z.string().max(OAUTH_SHORT_FIELD_MAX).optional(),
  client_id: z.string().min(1).max(OAUTH_SHORT_FIELD_MAX),
  redirect_uri: z.string().min(1).max(REDIRECT_URI_MAX_LEN),
  code_challenge: pkceCodeChallengeSchema,
  code_challenge_method: pkceCodeChallengeMethodSchema,
  scope: z.string().max(OAUTH_SCOPE_MAX).optional(),
  state: z
    .string()
    .min(16, { message: 'state must be at least 16 chars (RFC 6749 §10.12 — non-guessable random)' })
    .max(OAUTH_STATE_MAX),
})
export type AuthorizeQuery = z.infer<typeof authorizeQuerySchema>

export const authorizeBodySchema = authorizeQuerySchema.extend({
  action: z.enum(['approve', 'deny']),
})
export type AuthorizeBody = z.infer<typeof authorizeBodySchema>

export type AuthorizeResult =
  | { redirect_url: string; outcome: 'code'; code: string }
  | { redirect_url: string; outcome: 'denied' }
  | { redirect_url: string; outcome: 'error'; error: string; error_description: string }

export const codeStatusBodySchema = z.object({
  code: z.string().regex(/^[0-9a-f]{64}$/, { message: 'code must be the 64-hex authorization code' }),
})

export const tokenRequestSchema = z.object({
  grant_type: z.string().min(1).max(OAUTH_SHORT_FIELD_MAX),
  code: z.string().max(OAUTH_CREDENTIAL_MAX).optional(),
  redirect_uri: z.string().max(REDIRECT_URI_MAX_LEN).optional(),
  code_verifier: pkceCodeVerifierSchema.optional(),
  client_id: z.string().min(1).max(OAUTH_SHORT_FIELD_MAX),
  // why(security): optional here; the handler requires it for confidential clients.
  client_secret: z.string().min(1).max(OAUTH_CREDENTIAL_MAX).optional(),
  refresh_token: z.string().max(OAUTH_CREDENTIAL_MAX).optional(),
})
export type TokenRequestBody = z.infer<typeof tokenRequestSchema>

export const registrationRequestSchema = z.object({
  client_name: clientNameSchema,
  redirect_uris: z
    .array(loopbackHttp)
    .min(1)
    .max(MAX_REDIRECT_URIS, { message: `At most ${MAX_REDIRECT_URIS} redirect_uris are allowed` }),
  grant_types: z.array(z.string().max(OAUTH_SHORT_FIELD_MAX)).max(OAUTH_LIST_MAX).optional(),
  token_endpoint_auth_method: z.string().max(OAUTH_SHORT_FIELD_MAX).optional(),
  scope: z.string().max(OAUTH_SCOPE_MAX).optional(),
})
export type RegistrationRequestBody = z.infer<typeof registrationRequestSchema>

export const revokeRequestSchema = z.object({
  token: z.string().min(1).max(OAUTH_CREDENTIAL_MAX),
  token_type_hint: z.string().max(OAUTH_SHORT_FIELD_MAX).optional(),
  client_id: z.string().min(1).max(OAUTH_SHORT_FIELD_MAX),
  client_secret: z.string().min(1).max(OAUTH_CREDENTIAL_MAX),
})
export type RevokeRequestBody = z.infer<typeof revokeRequestSchema>
