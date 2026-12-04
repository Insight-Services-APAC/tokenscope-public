import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../drizzle/schema'
import { recordAuditEvent } from '../db/audit'
import { REFRESH_TOKEN_TTL_MS, reapAbandonedOAuthClients } from '../auth/oauth'

const DEFAULT_TTL_MS = REFRESH_TOKEN_TTL_MS
export const CLOSE_CHUNK = 500
const CLOSE_BUDGET_MS = 60_000

const ARTIFACT_GC_GRACE_HOURS = 24
const CREDENTIAL_GC_GRACE_DAYS = 30

export interface SessionGcResult {
  closedSessionIds: string[]
  closeBacklog: boolean
  authCodesDeleted: number
  emitHandoffsDeleted: number
  oauthTokensDeleted: number
  oauthClientsDeleted: number
  abandonedClientsDeleted: number
}

export function idleDevicePredicate(now: Date) {
  const nowIso = now.toISOString()
  const lastSignCutoff = new Date(now.getTime() - DEFAULT_TTL_MS).toISOString()
  return sql`
    ts_actual_end IS NULL
    AND COALESCE(last_bearer_at, ts_start) < ${lastSignCutoff}::timestamptz
    AND (ts_expected_end IS NULL OR ts_expected_end < ${nowIso}::timestamptz)`
}

export async function runSessionGc(
  db: PostgresJsDatabase<typeof schema>,
  now: Date = new Date(),
): Promise<SessionGcResult> {
  const nowIso = now.toISOString()

  // why(perf): devices close in chunks, one transaction each, so a large idle cohort cannot outlive the worker gateway ceiling.
  const idlePast = idleDevicePredicate(now)
  const closed: string[] = []
  const deadline = Date.now() + CLOSE_BUDGET_MS
  let closeBacklog = false
  for (;;) {
    const chunk = await db.transaction(async (tx) => {
      const rows = await tx.execute<{ instance_id: string; teammate_id: string }>(sql`
        UPDATE instance_attestation
           SET ts_actual_end = ${nowIso}::timestamptz
         WHERE instance_id IN (
                 SELECT instance_id FROM instance_attestation
                  WHERE ${idlePast}
                  LIMIT ${CLOSE_CHUNK}
                    FOR UPDATE SKIP LOCKED
               )
        RETURNING instance_id::text AS instance_id, teammate_id::text AS teammate_id
      `)
      for (const row of rows) {
        await recordAuditEvent(tx, {
          eventType: 'session-gc-closed',
          actorTeammateId: row.teammate_id,
          actorSystem: 'session-gc-worker',
          subjectKind: 'session',
          subjectId: row.instance_id,
          payload: { reason: 'abandoned', closedAt: now.toISOString() },
        })
      }
      return [...rows].map((row) => row.instance_id)
    })
    closed.push(...chunk)
    if (chunk.length < CLOSE_CHUNK) break
    if (Date.now() > deadline) {
      closeBacklog = true
      break
    }
  }

  const abandonedClients = await reapAbandonedOAuthClients(db, nowIso)
  const deadCodes = await db.execute<{ id: string }>(sql`
    DELETE FROM oauth_auth_code
     WHERE COALESCE(consumed_at, expires_at) < ${nowIso}::timestamptz - (${ARTIFACT_GC_GRACE_HOURS} * INTERVAL '1 hour')
    RETURNING id::text AS id
  `)
  const deadHandoffs = await db.execute<{ id: string }>(sql`
    DELETE FROM emit_handoff
     WHERE COALESCE(consumed_at, expires_at) < ${nowIso}::timestamptz - (${ARTIFACT_GC_GRACE_HOURS} * INTERVAL '1 hour')
    RETURNING id::text AS id
  `)
  const deadTokens = await db.execute<{ id: string }>(sql`
    DELETE FROM oauth_token
     WHERE COALESCE(revoked_at, refresh_expires_at) < ${nowIso}::timestamptz - (${CREDENTIAL_GC_GRACE_DAYS} * INTERVAL '1 day')
    RETURNING id::text AS id
  `)
  const deadClients = await db.execute<{ client_id: string }>(sql`
    DELETE FROM oauth_client c
     WHERE c.internal = false
       AND c.created_at < ${nowIso}::timestamptz - (${CREDENTIAL_GC_GRACE_DAYS} * INTERVAL '1 day')
       AND NOT EXISTS (SELECT 1 FROM oauth_token t WHERE t.client_id = c.client_id)
       AND NOT EXISTS (SELECT 1 FROM oauth_auth_code ac WHERE ac.client_id = c.client_id)
    RETURNING client_id::text AS client_id
  `)
  if (
    deadCodes.length ||
    deadHandoffs.length ||
    deadTokens.length ||
    deadClients.length ||
    abandonedClients.length
  ) {
    await recordAuditEvent(db, {
      eventType: 'oauth-gc-swept',
      actorTeammateId: null,
      actorSystem: 'session-gc-worker',
      subjectKind: 'system',
      subjectId: null,
      payload: {
        authCodesDeleted: deadCodes.length,
        emitHandoffsDeleted: deadHandoffs.length,
        oauthTokensDeleted: deadTokens.length,
        oauthClientsDeleted: deadClients.length,
        abandonedClientsDeleted: abandonedClients.length,
        sweptAt: now.toISOString(),
      },
    })
  }

  return {
    closedSessionIds: closed,
    closeBacklog,
    authCodesDeleted: deadCodes.length,
    emitHandoffsDeleted: deadHandoffs.length,
    oauthTokensDeleted: deadTokens.length,
    oauthClientsDeleted: deadClients.length,
    abandonedClientsDeleted: abandonedClients.length,
  }
}
