import { describe, it, expect } from 'vitest'
import {
  authorizeQuerySchema,
  tokenRequestSchema,
  revokeRequestSchema,
  registrationRequestSchema,
  OAUTH_SHORT_FIELD_MAX,
  OAUTH_CREDENTIAL_MAX,
  OAUTH_SCOPE_MAX,
  OAUTH_STATE_MAX,
  OAUTH_LIST_MAX,
  REDIRECT_URI_MAX_LEN,
} from '../../../shared/schemas/oauth'

const challenge = 'a'.repeat(43)
const uri = 'http://127.0.0.1:43117/callback'
const pad = (n: number) => 'x'.repeat(n)

const authorize = (over: Record<string, unknown> = {}) => ({
  client_id: '9a1e0000-0000-4000-8000-000000000001',
  redirect_uri: uri,
  code_challenge: challenge,
  code_challenge_method: 'S256',
  state: pad(43),
  ...over,
})

describe('authorize query limits', () => {
  it.each([
    ['response_type', OAUTH_SHORT_FIELD_MAX],
    ['client_id', OAUTH_SHORT_FIELD_MAX],
    ['redirect_uri', REDIRECT_URI_MAX_LEN],
    ['scope', OAUTH_SCOPE_MAX],
    ['state', OAUTH_STATE_MAX],
  ])('%s: accepted at the limit, refused one over', (field, max) => {
    expect(authorizeQuerySchema.safeParse(authorize({ [field]: pad(max) })).success).toBe(true)
    expect(authorizeQuerySchema.safeParse(authorize({ [field]: pad(max + 1) })).success).toBe(false)
  })
})

describe('token request limits', () => {
  const token = (over: Record<string, unknown> = {}) => ({ grant_type: 'authorization_code', client_id: 'c', ...over })
  it.each([
    ['grant_type', OAUTH_SHORT_FIELD_MAX],
    ['code', OAUTH_CREDENTIAL_MAX],
    ['redirect_uri', REDIRECT_URI_MAX_LEN],
    ['client_id', OAUTH_SHORT_FIELD_MAX],
    ['client_secret', OAUTH_CREDENTIAL_MAX],
    ['refresh_token', OAUTH_CREDENTIAL_MAX],
  ])('%s: accepted at the limit, refused one over', (field, max) => {
    expect(tokenRequestSchema.safeParse(token({ [field]: pad(max) })).success).toBe(true)
    expect(tokenRequestSchema.safeParse(token({ [field]: pad(max + 1) })).success).toBe(false)
  })
})

describe('revoke request limits', () => {
  const revoke = (over: Record<string, unknown> = {}) => ({ token: 't', client_id: 'c', client_secret: 's', ...over })
  it.each([
    ['token', OAUTH_CREDENTIAL_MAX],
    ['token_type_hint', OAUTH_SHORT_FIELD_MAX],
    ['client_id', OAUTH_SHORT_FIELD_MAX],
    ['client_secret', OAUTH_CREDENTIAL_MAX],
  ])('%s: accepted at the limit, refused one over', (field, max) => {
    expect(revokeRequestSchema.safeParse(revoke({ [field]: pad(max) })).success).toBe(true)
    expect(revokeRequestSchema.safeParse(revoke({ [field]: pad(max + 1) })).success).toBe(false)
  })
})

describe('registration request limits', () => {
  const reg = (over: Record<string, unknown> = {}) => ({ redirect_uris: [uri], ...over })
  it.each([
    ['token_endpoint_auth_method', OAUTH_SHORT_FIELD_MAX],
    ['scope', OAUTH_SCOPE_MAX],
  ])('%s: accepted at the limit, refused one over', (field, max) => {
    expect(registrationRequestSchema.safeParse(reg({ [field]: pad(max) })).success).toBe(true)
    expect(registrationRequestSchema.safeParse(reg({ [field]: pad(max + 1) })).success).toBe(false)
  })

  it('grant_types: at most OAUTH_LIST_MAX entries, each at most OAUTH_SHORT_FIELD_MAX', () => {
    const full = Array.from({ length: OAUTH_LIST_MAX }, () => 'refresh_token')
    expect(registrationRequestSchema.safeParse(reg({ grant_types: full })).success).toBe(true)
    expect(registrationRequestSchema.safeParse(reg({ grant_types: [...full, 'x'] })).success).toBe(false)
    expect(registrationRequestSchema.safeParse(reg({ grant_types: [pad(OAUTH_SHORT_FIELD_MAX)] })).success).toBe(true)
    expect(registrationRequestSchema.safeParse(reg({ grant_types: [pad(OAUTH_SHORT_FIELD_MAX + 1)] })).success).toBe(false)
  })
})
