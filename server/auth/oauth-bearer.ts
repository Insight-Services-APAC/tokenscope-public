import { createError, getHeader, setHeader, type H3Event } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { consola } from 'consola'
import { hashSessionToken } from './hmac'
import { getDb } from '../db'
import { deviceBoundEmitSql } from './emit-revocation'

const legacyBindingLogger = consola.withTag('oauth-bearer')

export interface BearerTeammate {
  teammateId: string
  email: string
  displayName: string | null
  role: string
  regionId: string
  orgPath: string
  scope: string
  instanceId: string | null
  clientId: string | null
}

type Db = PostgresJsDatabase<Record<string, unknown>>

function bearerError(event: H3Event, errorCode: string, detail: string): never {
  setHeader(
    event,
    'WWW-Authenticate',
    `Bearer error="${errorCode}", error_description="${detail.replace(/"/g, "'")}"`,
  )
  throw createError({
    statusCode: 401,
    statusMessage: 'Unauthenticated',
    data: {
      type: 'https://tokenscope.example.com/errors/oauth-bearer',
      title: 'Invalid bearer token',
      status: 401,
      detail,
    },
  })
}

interface TokenJoinRow extends Record<string, unknown> {
  teammate_id: string
  email: string
  display_name: string | null
  role: string
  region_id: string
  org_path: string
  scope: string
  access_expires_at: string | Date
  token_revoked_at: string | Date | null
  access_issued_at: string | Date
  teammate_revoked_at: string | Date | null
  teammate_is_active: boolean | null
  is_current: boolean
  prev_in_grace: boolean | null
  instance_id: string | null
  client_id: string | null
}

let legacyUnboundBearerHits = 0

function toMs(v: string | Date | null | undefined): number | null {
  if (!v) return null
  const ms = v instanceof Date ? v.getTime() : Date.parse(v)
  return Number.isFinite(ms) ? ms : null
}

export interface PresentedTokenInfo {
  teammateId: string
  scope: string
  instanceId: string | null
}

export async function presentedTokenInfo(
  event: H3Event,
  dbOverride?: Db,
): Promise<PresentedTokenInfo | null> {
  const header = getHeader(event, 'authorization') ?? ''
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (!match) return null
  const accessHash = hashSessionToken(match[1]!.trim())
  const db = dbOverride ?? (getDb() as unknown as Db)
  const rows = await db.execute<{ teammate_id: string; scope: string; instance_id: string | null }>(sql`
    SELECT teammate_id::text AS teammate_id, scope, instance_id::text AS instance_id
      FROM oauth_token
     WHERE access_token_hash = ${accessHash}
        OR prev_access_token_hash = ${accessHash}
     ORDER BY (access_token_hash = ${accessHash}) DESC
     LIMIT 1
  `)
  const row = [...rows][0]
  if (!row) return null
  return { teammateId: row.teammate_id, scope: row.scope, instanceId: row.instance_id }
}

export async function requireOAuthBearer(
  event: H3Event,
  scope?: string,
  dbOverride?: Db,
  requiredInstanceId?: string,
): Promise<BearerTeammate> {
  const header = getHeader(event, 'authorization') ?? ''
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (!match) {
    bearerError(event, 'invalid_request', 'Missing or malformed Authorization: Bearer header')
  }
  const rawToken = match[1]!.trim()
  const accessHash = hashSessionToken(rawToken)

  const db = dbOverride ?? (getDb() as unknown as Db)
  const rows = await db.execute<TokenJoinRow>(sql`
    SELECT t.teammate_id::text       AS teammate_id,
           tm.email                  AS email,
           tm.display_name           AS display_name,
           tm.role                   AS role,
           tm.region_id::text        AS region_id,
           ou.path::text             AS org_path,
           t.scope                   AS scope,
           t.access_expires_at       AS access_expires_at,
           t.revoked_at              AS token_revoked_at,
           t.access_issued_at        AS access_issued_at,
           -- why(security): a device-bound emit credential answers to emit_revoked_at; everything else answers to revoked_at.
           CASE WHEN ${deviceBoundEmitSql(sql`t`)} THEN tm.emit_revoked_at
                ELSE tm.revoked_at END AS teammate_revoked_at,
           tm.is_active              AS teammate_is_active,
           t.instance_id::text       AS instance_id,
           t.client_id::text         AS client_id,
           (t.access_token_hash = ${accessHash}) AS is_current,
           -- why(security): grace-window validity is judged DB-side; app-side Date.now() would reintroduce clock skew.
           (t.prev_valid_until > now()) AS prev_in_grace
      FROM oauth_token t
      JOIN teammate tm ON tm.id = t.teammate_id
      JOIN org_unit ou ON ou.id = tm.org_unit_id
     WHERE t.access_token_hash = ${accessHash}
        OR t.prev_access_token_hash = ${accessHash}
     ORDER BY (t.access_token_hash = ${accessHash}) DESC
     LIMIT 1
  `)
  const row = [...rows][0]
  if (!row) {
    bearerError(event, 'invalid_token', 'Bearer token is not recognised')
  }

  if (toMs(row.token_revoked_at) !== null) {
    bearerError(event, 'invalid_token', 'Bearer token has been revoked')
  }

  if (row.is_current) {
    const expMs = toMs(row.access_expires_at)
    if (expMs === null || expMs <= Date.now()) {
      bearerError(event, 'invalid_token', 'Bearer token has expired')
    }
  } else {
    if (row.prev_in_grace !== true) {
      bearerError(event, 'invalid_token', 'Bearer token has expired')
    }
  }

  // why(security): is_active = false denies every credential; the cleanup worker never sets revoked_at, so the revoked_at check cannot catch it.
  if (row.teammate_is_active !== true) {
    bearerError(event, 'invalid_token', 'The teammate bound to this token has been deactivated')
  }

  const issuedMs = toMs(row.access_issued_at) ?? 0
  const teammateRevokedMs = toMs(row.teammate_revoked_at)
  if (teammateRevokedMs !== null && teammateRevokedMs > issuedMs) {
    bearerError(event, 'invalid_token', 'The teammate bound to this token has been revoked')
  }

  const granted = row.scope ? row.scope.split(' ').filter(Boolean) : []
  if (scope && !granted.includes(scope)) {
    bearerError(event, 'insufficient_scope', `Token is missing the required scope: ${scope}`)
  }

  // why(security): a NULL instance binding stays permissive; rejecting it would 401 every pre-binding legacy device at once.
  if (requiredInstanceId && row.instance_id !== null && row.instance_id !== requiredInstanceId) {
    bearerError(event, 'invalid_token', 'Bearer token is not bound to this instance')
  }
  if (requiredInstanceId && row.instance_id === null) {
    legacyUnboundBearerHits += 1
    legacyBindingLogger.warn(
      'legacy NULL-bound emit credential accepted on an instance-scoped route (permissive branch — not attacker-reachable; see requireOAuthBearer)',
      {
        teammateId: row.teammate_id,
        requestedInstanceId: requiredInstanceId,
        totalHitsThisProcess: legacyUnboundBearerHits,
      },
    )
  }

  return {
    teammateId: row.teammate_id,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    regionId: row.region_id,
    orgPath: row.org_path,
    scope: row.scope,
    instanceId: row.instance_id,
    clientId: row.client_id,
  }
}
