// why(rls): system_client is admin-only under RLS and no identity exists yet when a token is presented, so the lookup goes through system_client_lookup() (mig 0211, SECURITY DEFINER); every other read and write runs in withSystemClientRls under the creator's identity.
import { randomBytes } from 'node:crypto'
import { createError, getHeader, setHeader, type H3Event } from 'h3'
import { sql } from 'drizzle-orm'
import { consola } from 'consola'
import { getDb } from '../db'
import { recordAuditEvent } from '../db/audit'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { withMachineRls } from '../db/machine-rls'
import type { RlsIsolation } from '../db/rls'
import { requestClock } from '../utils/request-clock'
import { hashSessionToken } from '../auth/hmac'
import { enforceRateLimit } from './rate-limit'
import type { SystemScope } from '../../shared/system-access/types'
import { clientAddress } from '../utils/client-address'

export const SYSTEM_TOKEN_PATTERN = /^tsk_[A-Za-z0-9_-]{43}$/
const TOKEN_HINT_LENGTH = 4

export interface IssuedSystemToken {
  token: string
  hash: string
  hint: string
}

export function issueSystemToken(): IssuedSystemToken {
  const token = `tsk_${randomBytes(32).toString('base64url')}`
  return { token, hash: hashSessionToken(token), hint: token.slice(-TOKEN_HINT_LENGTH) }
}

export interface SystemClient {
  id: string
  name: string
  scope: SystemScope
  rateLimitPerMinute: number
  creator: { teammateId: string; regionId: string; orgPath: string; role: string }
}

interface LookupRow extends Record<string, unknown> {
  id: string
  name: string
  scope_kind: 'regions' | 'projects'
  region_ids: string[]
  project_ids: string[]
  rate_limit_per_minute: number
  revoked_at: string | Date | null
  creator_id: string
  creator_region_id: string
  creator_org_path: string
  creator_role: string
}

export function systemClientError(
  event: H3Event,
  status: 401 | 429,
  type: string,
  title: string,
  detail: string,
): never {
  if (status === 401) setHeader(event, 'WWW-Authenticate', 'Bearer realm="tokenscope-feed"')
  throw createError({
    statusCode: status,
    statusMessage: title,
    data: { type: `https://tokenscope.example.com/errors/${type}`, title, status, detail },
  })
}

export function presentedToken(event: H3Event): string | null {
  const header = getHeader(event, 'authorization')
  if (!header) return null
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return m ? m[1]! : null
}

export function requestSource(event: H3Event): { ip: string | null; ua: string | null } {
  return {
    ip: clientAddress(event) ?? null,
    ua: getHeader(event, 'user-agent') ?? null,
  }
}

// why(security): the client row is read on every request so a revoke bites at once; a token that matches nothing is logged and never written to the audit table, which anyone on the internet could fill.
export async function requireSystemClient(event: H3Event): Promise<SystemClient> {
  const token = presentedToken(event)
  if (!token || !SYSTEM_TOKEN_PATTERN.test(token)) {
    systemClientError(event, 401, 'system-token', 'Invalid system token', 'Send the token as Authorization: Bearer tsk_...')
  }
  const rows = await getDb().execute<LookupRow>(sql`SELECT * FROM system_client_lookup(${hashSessionToken(token)})`)
  const row = [...rows][0]
  if (!row) {
    consola.warn('[system-access] unknown token refused', { path: event.path })
    systemClientError(event, 401, 'system-token', 'Invalid system token', 'This token is not recognised.')
  }
  const client: SystemClient = {
    id: row.id,
    name: row.name,
    scope:
      row.scope_kind === 'regions'
        ? { kind: 'regions', regionIds: row.region_ids }
        : { kind: 'projects', projectIds: row.project_ids },
    rateLimitPerMinute: row.rate_limit_per_minute,
    creator: {
      teammateId: row.creator_id,
      regionId: row.creator_region_id,
      orgPath: row.creator_org_path,
      role: row.creator_role,
    },
  }
  const { ip, ua } = requestSource(event)
  const allowed = await withSystemClientRls(client, (tx) => enforceRateLimit(tx, client.id, client.rateLimitPerMinute, new Date(requestClock(event).now)))
  if (!allowed.ok) {
    // why(rbac): a revoked token over its limit is refused without an audit row, so a revoked token's holder cannot add rows without bound; at most the limit's worth a minute is written for it.
    if (!row.revoked_at) {
      await auditSystemCall(client, {
        eventType: 'system-client-denied',
        payload: { reason: 'rate-limited', path: event.path, limit_per_minute: client.rateLimitPerMinute },
        ip,
        ua,
      })
    }
    setHeader(event, 'Retry-After', allowed.retryAfterSeconds)
    systemClientError(
      event,
      429,
      'rate-limited',
      'Too many requests',
      `This system identity may make ${client.rateLimitPerMinute} calls a minute. Retry in ${allowed.retryAfterSeconds} seconds.`,
    )
  }
  if (row.revoked_at) {
    await auditSystemCall(client, { eventType: 'system-client-denied', payload: { reason: 'revoked', path: event.path }, ip, ua })
    systemClientError(event, 401, 'system-token', 'System token revoked', 'This token has been revoked by an admin.')
  }
  return client
}

// why(rls): the creator's identity is only the RLS context; what a client may read is bounded by its scope in the SQL.
export function withSystemClientRls<T>(
  client: SystemClient,
  fn: (tx: PostgresJsDatabase<typeof schema>) => Promise<T>,
  opts: { isolationLevel?: RlsIsolation } = {},
): Promise<T> {
  return withMachineRls(
    {
      teammateId: client.creator.teammateId,
      regionId: client.creator.regionId,
      orgPath: client.creator.orgPath,
      role: client.creator.role,
    },
    fn,
    opts,
  )
}

export async function auditSystemCall(
  client: SystemClient,
  input: { eventType: string; payload: Record<string, unknown>; ip: string | null; ua: string | null },
): Promise<void> {
  await withSystemClientRls(client, (tx) =>
    recordAuditEvent(tx, {
      eventType: input.eventType,
      actorSystem: `system-client:${client.id}`,
      subjectKind: 'system-client',
      subjectId: client.id,
      payload: { client_name: client.name, ...input.payload },
      ipAddress: input.ip,
      userAgent: input.ua,
    }),
  )
}

// why(security): a read that fails after the rate counter committed is audited in its own transaction and the original error rethrown; the payload names the request, never the error text, which could carry SQL or data.
export async function auditFailedSystemCall<T>(
  client: SystemClient,
  ctx: { payload: Record<string, unknown>; ip: string | null; ua: string | null },
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run()
  } catch (err) {
    try {
      await auditSystemCall(client, {
        eventType: 'system-client-failed',
        payload: { outcome: 'failed', ...ctx.payload },
        ip: ctx.ip,
        ua: ctx.ua,
      })
    } catch (auditErr) {
      consola.error('system-client failure audit could not be written', auditErr instanceof Error ? auditErr.name : 'unknown')
    }
    throw err
  }
}
