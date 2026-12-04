import { randomBytes } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { hashSessionToken } from './hmac'
import { issueTokens, type IssuedTokens } from './oauth'
import { oauthClient } from '../../drizzle/schema'

type Db = PostgresJsDatabase<Record<string, unknown>>

// why(security): the emit client is identified by the server-set internal flag, not this name; public registration rejects the name as defence in depth.
export const EMIT_CLIENT_NAME = 'tokenscope-emit'

export async function ensureEmitClient(db: Db): Promise<string> {
  const existing = await db
    .select({ clientId: oauthClient.clientId })
    .from(oauthClient)
    .where(eq(oauthClient.internal, true))
    .limit(1)
  if (existing[0]) return existing[0].clientId

  const [row] = await db
    .insert(oauthClient)
    .values({
      clientSecretHash: hashSessionToken(randomBytes(32).toString('hex')),
      clientName: EMIT_CLIENT_NAME,
      redirectUris: ['http://127.0.0.1/__tokenscope_emit_unused__'],
      internal: true,
    })
    .onConflictDoNothing()
    .returning({ clientId: oauthClient.clientId })

  if (row) return row.clientId

  const [winner] = await db
    .select({ clientId: oauthClient.clientId })
    .from(oauthClient)
    .where(eq(oauthClient.internal, true))
    .limit(1)
  if (!winner) throw new Error('Failed to provision the internal emit OAuth client')
  return winner.clientId
}

export interface EmitCredential {
  clientId: string
  tokens: IssuedTokens
}

export async function issueEmitCredential(db: Db, teammateId: string): Promise<EmitCredential> {
  const clientId = await ensureEmitClient(db)
  const tokens = await issueTokens(db, {
    teammateId,
    clientId,
    scope: 'tokenscope.emit',
  })
  return { clientId, tokens }
}
