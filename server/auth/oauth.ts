import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { and, eq, isNull, or, sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { hashSessionToken, constantTimeEqualHex } from './hmac'
import { oauthClient, oauthAuthCode, oauthToken } from '../../drizzle/schema'
import { clientNameSchema, MAX_REDIRECT_URIS, REDIRECT_URI_MAX_LEN } from '../../shared/schemas/oauth'
import { deviceBoundEmitSql } from './emit-revocation'

export const OAUTH_SCOPES = ['tokenscope.read', 'tokenscope.tag', 'tokenscope.emit'] as const
export type OAuthScope = (typeof OAUTH_SCOPES)[number]

export function isValidScope(s: string): s is OAuthScope {
  return (OAUTH_SCOPES as readonly string[]).includes(s)
}

// why(security): tokenscope.emit is excluded here so the durable emit credential never issues over the LLM-adjacent consent flow.
export const INTERACTIVE_GRANTABLE_SCOPES: readonly string[] = ['tokenscope.read', 'tokenscope.tag']

export function computeGrantedScopes(scopeParam: string | undefined): OAuthScope[] {
  if (!scopeParam) return ['tokenscope.read']
  return scopeParam
    .split(' ')
    .filter((s): s is OAuthScope => Boolean(s) && (INTERACTIVE_GRANTABLE_SCOPES as readonly string[]).includes(s))
}

export const AUTH_CODE_TTL_MS = 5 * 60 * 1000
export const ACCESS_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000

export function deviceIdleWindowEnd() {
  return sql`now() + make_interval(secs => ${REFRESH_TOKEN_TTL_MS / 1000})`
}
export const ACCESS_TOKEN_GRACE_MS = 60 * 1000

export class OAuthError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'OAuthError'
  }
}

type Db = PostgresJsDatabase<Record<string, unknown>>

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]']
export function isValidRedirectUri(uri: string): boolean {
  try {
    const parsed = new URL(uri)
    if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.includes(parsed.hostname)) return true
    if (parsed.protocol === 'http:' && /^127\.\d+\.\d+\.\d+$/.test(parsed.hostname)) return true
    return false
  } catch {
    return false
  }
}

export function validatePkce(codeVerifier: string, codeChallenge: string, method: string): boolean {
  if (method !== 'S256') return false
  const computed = createHash('sha256').update(codeVerifier).digest('base64url')
  if (computed.length !== codeChallenge.length) return false
  return timingSafeEqual(Buffer.from(computed), Buffer.from(codeChallenge))
}

export interface RegisteredClient {
  clientId: string
  clientSecret: string
  clientName: string
  redirectUris: string[]
  clientSecretExpiresAt: number
}

export const RESERVED_EMIT_CLIENT_NAME = 'tokenscope-emit'

export const MAX_OAUTH_CLIENTS = 1000

export const HARD_MAX_OAUTH_CLIENTS = 10 * MAX_OAUTH_CLIENTS

export const MAX_CLIENT_SECRET_AGE_MS = 365 * 24 * 60 * 60 * 1000

const SOURCE_WINDOW_MS = 60 * 60 * 1000
export const SOURCE_REGISTRATION_LIMIT = 20
export const MAX_TRACKED_SOURCES = 10_000
export const SOURCE_SWEEP_BATCH = 8
const recentRegistrationsBySource = new Map<string, number[]>()

function recentSourceRegistrationCount(source: string, now: number): number {
  const timestamps = recentRegistrationsBySource.get(source)
  if (!timestamps) return 0
  const cutoff = now - SOURCE_WINDOW_MS
  const live = timestamps.filter((ts) => ts > cutoff)
  if (live.length > 0) recentRegistrationsBySource.set(source, live)
  else recentRegistrationsBySource.delete(source)
  return live.length
}

function sweepExpiredSources(now: number): void {
  const cutoff = now - SOURCE_WINDOW_MS
  let examined = 0
  for (const [key, timestamps] of recentRegistrationsBySource) {
    if (examined++ >= SOURCE_SWEEP_BATCH) return
    const newest = timestamps[timestamps.length - 1]
    if (newest !== undefined && newest > cutoff) return
    recentRegistrationsBySource.delete(key)
  }
}

export function recordSourceRegistration(source: string, now: number): void {
  sweepExpiredSources(now)
  const timestamps = recentRegistrationsBySource.get(source) ?? []
  timestamps.push(now)
  if (timestamps.length > SOURCE_REGISTRATION_LIMIT) {
    timestamps.splice(0, timestamps.length - SOURCE_REGISTRATION_LIMIT)
  }
  recentRegistrationsBySource.delete(source)
  if (recentRegistrationsBySource.size >= MAX_TRACKED_SOURCES) {
    const oldest = recentRegistrationsBySource.keys().next()
    if (!oldest.done) recentRegistrationsBySource.delete(oldest.value)
  }
  recentRegistrationsBySource.set(source, timestamps)
}

let registrationsSinceStart = 0

export function noteRegistration(): number {
  registrationsSinceStart += 1
  return registrationsSinceStart
}

export function trackedSourceCountForTest(): number {
  return recentRegistrationsBySource.size
}

export const ABANDONED_REGISTRATION_GRACE_HOURS = 1

export async function reapAbandonedOAuthClients(
  db: Pick<Db, 'execute'>,
  nowIso: string,
): Promise<string[]> {
  const rows = await db.execute<{ client_id: string }>(sql`
    DELETE FROM oauth_client c
     WHERE c.internal = false
       AND c.created_at < ${nowIso}::timestamptz - (${ABANDONED_REGISTRATION_GRACE_HOURS} * INTERVAL '1 hour')
       AND NOT EXISTS (SELECT 1 FROM oauth_token t WHERE t.client_id = c.client_id)
       AND NOT EXISTS (SELECT 1 FROM oauth_auth_code ac WHERE ac.client_id = c.client_id)
    RETURNING client_id::text AS client_id
  `)
  return [...rows].map((r) => r.client_id)
}

export async function registerClient(
  db: Db,
  input: { clientName?: string; redirectUris: string[]; source?: string },
): Promise<RegisteredClient> {
  if (!input.redirectUris || input.redirectUris.length === 0) {
    throw new OAuthError('invalid_client_metadata', 'At least one redirect_uri is required')
  }
  if (input.redirectUris.length > MAX_REDIRECT_URIS) {
    throw new OAuthError(
      'invalid_client_metadata',
      `At most ${MAX_REDIRECT_URIS} redirect_uris are allowed`,
    )
  }
  for (const uri of input.redirectUris) {
    if (uri.length > REDIRECT_URI_MAX_LEN) {
      throw new OAuthError(
        'invalid_redirect_uri',
        `redirect_uri must be at most ${REDIRECT_URI_MAX_LEN} characters`,
      )
    }
    if (!isValidRedirectUri(uri)) {
      throw new OAuthError(
        'invalid_redirect_uri',
        `Invalid redirect_uri: ${uri}. Must be loopback http:// (localhost / 127.0.0.0/8 / ::1).`,
      )
    }
  }

  const clientName = input.clientName || 'MCP Client'
  const nameCheck = clientNameSchema.safeParse(input.clientName)
  if (!nameCheck.success) {
    throw new OAuthError(
      'invalid_client_metadata',
      nameCheck.error.issues[0]?.message ?? 'Invalid client_name',
    )
  }
  if (clientName === RESERVED_EMIT_CLIENT_NAME) {
    throw new OAuthError('invalid_client_metadata', 'client_name is reserved')
  }

  const now = Date.now()
  const source = input.source ?? 'unknown'

  const clientSecret = randomBytes(32).toString('hex')
  const row = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('oauth_client_registration'))`)
    const countClients = async () => {
      const countRows = await tx.execute<{ count: string }>(
        sql`SELECT COUNT(*)::text AS count FROM oauth_client`,
      )
      return Number([...countRows][0]?.count ?? 0)
    }
    let globalCount = await countClients()
    if (globalCount >= MAX_OAUTH_CLIENTS) {
      const reaped = await reapAbandonedOAuthClients(tx, new Date(now).toISOString())
      if (reaped.length > 0) globalCount = await countClients()
    }
    const sourceCount = recentSourceRegistrationCount(source, now)
    if (globalCount >= HARD_MAX_OAUTH_CLIENTS) {
      throw new OAuthError('temporarily_unavailable', 'Client registration limit reached')
    }
    if (sourceCount >= SOURCE_REGISTRATION_LIMIT) {
      throw new OAuthError('temporarily_unavailable', 'Client registration limit reached')
    }
    const [inserted] = await tx
      .insert(oauthClient)
      .values({
        clientSecretHash: hashSessionToken(clientSecret),
        clientName,
        redirectUris: input.redirectUris,
        internal: false,
      })
      .returning({ clientId: oauthClient.clientId, createdAt: oauthClient.createdAt })
    if (inserted) recordSourceRegistration(source, now)
    return inserted
  })

  if (!row) throw new OAuthError('server_error', 'Client registration failed')

  const clientSecretExpiresAt = Math.floor(
    (new Date(row.createdAt).getTime() + MAX_CLIENT_SECRET_AGE_MS) / 1000,
  )

  return {
    clientId: row.clientId,
    clientSecret,
    clientName,
    redirectUris: input.redirectUris,
    clientSecretExpiresAt,
  }
}

export interface ClientRow {
  clientId: string
  clientName: string
  redirectUris: string[]
  internal: boolean
}

export async function getClient(db: Db, clientId: string): Promise<ClientRow | null> {
  if (!isUuid(clientId)) return null
  const [row] = await db
    .select({
      clientId: oauthClient.clientId,
      clientName: oauthClient.clientName,
      redirectUris: oauthClient.redirectUris,
      internal: oauthClient.internal,
    })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId))
    .limit(1)
  return row ?? null
}

export async function validateClientCredentials(
  db: Db,
  clientId: string,
  clientSecret: string,
): Promise<ClientRow | null> {
  if (!isUuid(clientId)) return null
  const [row] = await db
    .select({
      clientId: oauthClient.clientId,
      clientName: oauthClient.clientName,
      redirectUris: oauthClient.redirectUris,
      internal: oauthClient.internal,
      clientSecretHash: oauthClient.clientSecretHash,
      createdAt: oauthClient.createdAt,
    })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId))
    .limit(1)
  if (!row) return null
  if (!constantTimeEqualHex(hashSessionToken(clientSecret), row.clientSecretHash)) return null
  // why(security): an expired client secret authenticates as invalid, same as a wrong one, so no error leaks which case applied.
  if (!row.internal && Date.now() - new Date(row.createdAt).getTime() > MAX_CLIENT_SECRET_AGE_MS) {
    return null
  }
  return {
    clientId: row.clientId,
    clientName: row.clientName,
    redirectUris: row.redirectUris,
    internal: row.internal,
  }
}

export async function issueAuthCode(
  db: Db,
  params: {
    clientId: string
    teammateId: string
    redirectUri: string
    scope: string
    codeChallenge: string
    codeChallengeMethod: string
    sessionIssuedAt: string
  },
): Promise<string> {
  const sessionIssuedMs = Date.parse(params.sessionIssuedAt)
  const code = randomBytes(32).toString('hex')
  await db.insert(oauthAuthCode).values({
    codeHash: hashSessionToken(code),
    clientId: params.clientId,
    teammateId: params.teammateId,
    redirectUri: params.redirectUri,
    codeChallenge: params.codeChallenge,
    codeChallengeMethod: params.codeChallengeMethod,
    scope: params.scope,
    expiresAt: new Date(Date.now() + AUTH_CODE_TTL_MS),
    sessionIssuedAt: new Date(Number.isFinite(sessionIssuedMs) ? sessionIssuedMs : 0),
  })
  return code
}

export interface ConsumedAuthCode {
  id: string
  clientId: string
  teammateId: string
  redirectUri: string
  scope: string
  codeChallenge: string
  codeChallengeMethod: string
}

// why(security): the code CAS refuses a deactivated or revoked teammate, so a retired account cannot re-arm with an outstanding code.
// why(security): locks the teammate row FOR NO KEY UPDATE so a concurrent role change or revoke-sessions cannot miss the new token.
export async function consumeAuthCode(db: Db, rawCode: string): Promise<ConsumedAuthCode | null> {
  const codeHash = hashSessionToken(rawCode)
  await db.execute(sql`SET LOCAL lock_timeout = '5s'`)
  await db.execute(sql`
    SELECT 1 FROM teammate
     WHERE id = (SELECT teammate_id FROM oauth_auth_code WHERE code_hash = ${codeHash})
       FOR NO KEY UPDATE
  `)
  const rows = await db.execute<{
    id: string
    client_id: string
    teammate_id: string
    redirect_uri: string
    scope: string
    code_challenge: string
    code_challenge_method: string
  }>(sql`
    UPDATE oauth_auth_code
       SET consumed_at = now()
     WHERE code_hash = ${codeHash}
       AND consumed_at IS NULL
       AND expires_at > now()
       AND EXISTS (
             SELECT 1 FROM teammate tm
              WHERE tm.id = oauth_auth_code.teammate_id
                AND tm.is_active IS TRUE
                AND (tm.revoked_at IS NULL
                     OR tm.revoked_at < LEAST(oauth_auth_code.created_at, oauth_auth_code.session_issued_at))
           )
    RETURNING id::text AS id,
              client_id::text AS client_id,
              teammate_id::text AS teammate_id,
              redirect_uri,
              scope,
              code_challenge,
              code_challenge_method
  `)
  const row = [...rows][0]
  if (!row) return null
  return {
    id: row.id,
    clientId: row.client_id,
    teammateId: row.teammate_id,
    redirectUri: row.redirect_uri,
    scope: row.scope,
    codeChallenge: row.code_challenge,
    codeChallengeMethod: row.code_challenge_method,
  }
}

export async function markAuthCodeTokenIssued(db: Db, authCodeId: string): Promise<void> {
  await db.update(oauthAuthCode).set({ tokenIssuedAt: sql`now()` }).where(eq(oauthAuthCode.id, authCodeId))
}

export async function isAuthCodeRedeemed(db: Db, rawCode: string, teammateId: string): Promise<boolean> {
  const [row] = await db
    .select({ tokenIssuedAt: oauthAuthCode.tokenIssuedAt })
    .from(oauthAuthCode)
    .where(and(eq(oauthAuthCode.codeHash, hashSessionToken(rawCode)), eq(oauthAuthCode.teammateId, teammateId)))
    .limit(1)
  return !!row?.tokenIssuedAt
}

export interface IssuedTokens {
  access_token: string
  token_type: 'bearer'
  expires_in: number
  refresh_token: string
  scope: string
}

export async function issueTokens(
  db: Db,
  params: { teammateId: string; clientId: string; scope: string },
): Promise<IssuedTokens> {
  const scopeArray = params.scope ? params.scope.split(' ').filter(Boolean) : []
  if (scopeArray.length === 0) {
    throw new OAuthError('invalid_scope', 'At least one scope is required')
  }
  const invalid = scopeArray.filter((s) => !isValidScope(s))
  if (invalid.length > 0) {
    throw new OAuthError('invalid_scope', `Invalid scope(s): ${invalid.join(', ')}`)
  }

  const accessToken = randomBytes(32).toString('base64url')
  const refreshToken = randomBytes(32).toString('base64url')
  const now = Date.now()

  // why(security): the is_active gate is inside the INSERT, not a read before it, so a concurrent deactivation cannot be straddled.
  const inserted = await db.execute<{ id: string }>(sql`
    INSERT INTO oauth_token (
      access_token_hash, refresh_token_hash, client_id, teammate_id, scope,
      access_issued_at, access_expires_at, refresh_issued_at, refresh_expires_at
    )
    SELECT ${hashSessionToken(accessToken)},
           ${hashSessionToken(refreshToken)},
           ${params.clientId}::uuid,
           ${params.teammateId}::uuid,
           ${params.scope},
           ${new Date(now).toISOString()}::timestamptz,
           ${new Date(now + ACCESS_TOKEN_TTL_MS).toISOString()}::timestamptz,
           ${new Date(now).toISOString()}::timestamptz,
           ${new Date(now + REFRESH_TOKEN_TTL_MS).toISOString()}::timestamptz
     WHERE EXISTS (
             SELECT 1 FROM teammate tm
              WHERE tm.id = ${params.teammateId}::uuid
                AND tm.is_active IS TRUE
           )
    RETURNING id::text AS id
  `)
  if ([...inserted].length === 0) {
    throw new OAuthError('invalid_grant', 'The teammate is not active')
  }

  return {
    access_token: accessToken,
    token_type: 'bearer',
    expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
    refresh_token: refreshToken,
    scope: params.scope,
  }
}

// why(security): refresh is non-rotating; revocation, deactivation or an ended bound device ends it, all checked in one UPDATE.
export async function refreshAccessToken(
  db: Db,
  refreshToken: string,
  clientId: string,
): Promise<IssuedTokens & { teammateId: string }> {
  const refreshHash = hashSessionToken(refreshToken)
  const newAccessToken = randomBytes(32).toString('base64url')
  const now = Date.now()
  const accessExpiresAt = new Date(now + ACCESS_TOKEN_TTL_MS)
  const accessIssuedAt = new Date(now)

  const rows = await db.execute<{ teammate_id: string; scope: string }>(sql`
    UPDATE oauth_token t
       SET prev_access_token_hash = t.access_token_hash,
           prev_valid_until  = now() + make_interval(secs => ${ACCESS_TOKEN_GRACE_MS / 1000}),
           access_token_hash = ${hashSessionToken(newAccessToken)},
           access_issued_at  = ${accessIssuedAt.toISOString()},
           access_expires_at = ${accessExpiresAt.toISOString()},
           last_used_at      = now(),
           refresh_expires_at = CASE
             WHEN t.instance_id IS NULL THEN t.refresh_expires_at
             ELSE GREATEST(t.refresh_expires_at, ${deviceIdleWindowEnd()})
           END
      FROM teammate tm
     WHERE t.teammate_id = tm.id
       AND t.refresh_token_hash = ${refreshHash}
       AND t.revoked_at IS NULL
       AND t.refresh_expires_at > now()
       AND t.client_id = ${clientId}::uuid
       AND NOT (
         CASE WHEN ${deviceBoundEmitSql(sql`t`)}
              THEN tm.emit_revoked_at IS NOT NULL AND tm.emit_revoked_at > t.refresh_issued_at
              ELSE tm.revoked_at IS NOT NULL AND tm.revoked_at > t.refresh_issued_at
         END
       )
       AND tm.is_active IS TRUE
       AND (
         t.instance_id IS NULL
         OR EXISTS (
           SELECT 1 FROM instance_attestation ia
            WHERE ia.instance_id = t.instance_id
              AND ia.teammate_id = t.teammate_id
              AND ia.ts_actual_end IS NULL
              AND ia.ts_purged IS NULL
         )
       )
    RETURNING t.teammate_id::text AS teammate_id, t.scope AS scope
  `)
  const row = [...rows][0]
  if (!row) {
    throw new OAuthError('invalid_grant', 'Refresh token is invalid, expired, or revoked')
  }

  return {
    access_token: newAccessToken,
    token_type: 'bearer',
    expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
    refresh_token: refreshToken,
    scope: row.scope,
    teammateId: row.teammate_id,
  }
}

export async function revokeOAuthToken(
  db: Db,
  token: string,
  clientId: string,
): Promise<{ teammateId: string } | null> {
  const hash = hashSessionToken(token)
  // why(security): a client may revoke only tokens issued to it, even if it learns another client token.
  const [row] = await db
    .update(oauthToken)
    .set({ revokedAt: new Date() })
    .where(
      and(
        or(
          eq(oauthToken.refreshTokenHash, hash),
          eq(oauthToken.accessTokenHash, hash),
          eq(oauthToken.prevAccessTokenHash, hash),
        ),
        eq(oauthToken.clientId, clientId),
        isNull(oauthToken.revokedAt),
      ),
    )
    .returning({ teammateId: oauthToken.teammateId })
  return row ?? null
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
function isUuid(s: string): boolean {
  return UUID_RE.test(s)
}
