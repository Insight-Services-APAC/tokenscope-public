import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export type RateVerdict = { ok: true; calls: number } | { ok: false; retryAfterSeconds: number }

const MINUTE_MS = 60_000

// why(invariant): one atomic increment per (client, UTC minute) so concurrent instances cannot read the same count; a call over the limit still counts, and `now` is the caller's resolved instant.
export async function enforceRateLimit(tx: Tx, clientId: string, limitPerMinute: number, now: Date): Promise<RateVerdict> {
  const minute = new Date(Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS).toISOString()
  const rows = await tx.execute<{ calls: number }>(sql`
    INSERT INTO system_client_rate (client_id, minute, calls)
    VALUES (${clientId}::uuid, ${minute}::timestamptz, 1)
    ON CONFLICT (client_id, minute) DO UPDATE SET calls = system_client_rate.calls + 1
    RETURNING calls`)
  const calls = Number([...rows][0]?.calls ?? 1)
  if (calls === 1) {
    await tx.execute(sql`
      DELETE FROM system_client_rate WHERE client_id = ${clientId}::uuid AND minute < ${minute}::timestamptz - interval '1 hour'`)
  }
  if (calls > limitPerMinute) {
    return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((Date.parse(minute) + MINUTE_MS - now.getTime()) / 1000)) }
  }
  return { ok: true, calls }
}
