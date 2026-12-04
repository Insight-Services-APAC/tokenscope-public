import { sql } from 'drizzle-orm'
import { defineDriver } from 'unstorage'
import { getDb } from '../db'
import { LIKE_ESCAPE, escapeLikeLiteral } from '../utils/sql-like'

export const PG_KV_DRIVER_NAME = 'pg-kv'

export interface PgKvOptions {
  mount: string
  ttlSeconds?: number
  sweepIntervalMs?: number
}

// why(security): base is a key prefix, not a SQL pattern; LIKE wildcards are escaped so % or _ cannot widen the scan.
function likePrefix(base: string | undefined): string {
  return escapeLikeLiteral(base ?? '') + '%'
}

const DEFAULT_TTL_SECONDS = 60 * 60 * 24 * 30
const DEFAULT_SWEEP_INTERVAL_MS = 10 * 60 * 1000

export async function sweepExpiredKv(mount: string): Promise<number> {
  const rows = await getDb().execute<{ key: string }>(sql`
    DELETE FROM kv_store
     WHERE mount = ${mount} AND expires_at IS NOT NULL AND expires_at <= now()
    RETURNING key
  `)
  return [...rows].length
}

export default defineDriver<PgKvOptions>((opts) => {
  const mount = opts.mount
  const ttlSeconds = opts.ttlSeconds ?? DEFAULT_TTL_SECONDS
  const sweepIntervalMs = opts.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS
  let lastSweptAt = Date.now()

  function maybeSweep(): void {
    const now = Date.now()
    if (now - lastSweptAt < sweepIntervalMs) return
    lastSweptAt = now
    // why(perf): the expiry sweep is not awaited, so it never delays or fails the session write that triggered it.
    void sweepExpiredKv(mount).catch(() => {})
  }

  function expiryFor(ttl?: number): number | null {
    const seconds = ttl ?? ttlSeconds
    return seconds > 0 ? seconds : null
  }

  return {
    name: PG_KV_DRIVER_NAME,
    flags: { ttl: true },
    options: opts,

    async hasItem(key) {
      const rows = await getDb().execute<{ one: number }>(sql`
        SELECT 1 AS one FROM kv_store
         WHERE mount = ${mount} AND key = ${key}
           AND (expires_at IS NULL OR expires_at > now())
         LIMIT 1
      `)
      return [...rows].length > 0
    },

    async getItem(key) {
      const rows = await getDb().execute<{ value: string }>(sql`
        SELECT value FROM kv_store
         WHERE mount = ${mount} AND key = ${key}
           AND (expires_at IS NULL OR expires_at > now())
         LIMIT 1
      `)
      return [...rows][0]?.value ?? null
    },

    async setItem(key, value, topts) {
      const seconds = expiryFor(topts?.ttl as number | undefined)
      const expiresAt =
        seconds === null ? sql`NULL` : sql`now() + make_interval(secs => ${seconds})`
      await getDb().execute(sql`
        INSERT INTO kv_store (mount, key, value, expires_at, updated_at)
        VALUES (${mount}, ${key}, ${value}, ${expiresAt}, now())
        ON CONFLICT (mount, key) DO UPDATE
          SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at, updated_at = now()
      `)
      maybeSweep()
    },

    async removeItem(key) {
      await getDb().execute(sql`DELETE FROM kv_store WHERE mount = ${mount} AND key = ${key}`)
    },

    async getKeys(base) {
      const prefix = likePrefix(base)
      const rows = await getDb().execute<{ key: string }>(sql`
        SELECT key FROM kv_store
         WHERE mount = ${mount}
           AND (expires_at IS NULL OR expires_at > now())
           AND key LIKE ${prefix} ESCAPE ${LIKE_ESCAPE}
         ORDER BY key
      `)
      return [...rows].map((r) => r.key)
    },

    async clear(base) {
      const prefix = likePrefix(base)
      await getDb().execute(sql`
        DELETE FROM kv_store
         WHERE mount = ${mount} AND key LIKE ${prefix} ESCAPE ${LIKE_ESCAPE}
      `)
    },
  }
})
