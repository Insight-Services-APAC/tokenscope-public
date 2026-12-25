import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { CODEX_TOOL } from '../../shared/usage/openai-surface'
import { CACHE_READS_ARM_MINUTES } from './cache-reads-handoff'
import { PROVIDER_ARCHIVE_FLOOR_SQL } from './provider-retention'

type Db = PostgresJsDatabase<typeof schema>

export const UNPRICED_TOKENS_HANDOFF_KEY = 'unpriced-tokens-0258'
// why(invariant): the archive floor the 0258 rebuild stopped at. The floor moves on later and passes rows that were rebuilt, so the one that counts is kept.
export const UNPRICED_TOKENS_FLOOR_KEY = 'unpriced-tokens-0258-floor'
export const UNPRICED_RECORDS_HANDOFF_KEY = 'unpriced-records-0264'

export type UnpricedTokensHandoffState = 'armed' | 'rebuild' | 'done'

// why(invariant): Codex rows written before migration 0258 read zero unpriced tokens; this rebuilds Codex's days once so a partly priced day is flagged. The new code's own scheduled run queues it after the previous revision's workers have drained, never the migration (as cache-reads-handoff.ts). Days the rebuild cannot reach (below an enabled provider archive floor) keep the whole-row reading, as before 0258.
export function advanceUnpricedTokensHandoff(db: Db): Promise<UnpricedTokensHandoffState> {
  return advanceCodexRebuild(db, UNPRICED_TOKENS_HANDOFF_KEY, '0258: unpriced tokens apart in the rollup', UNPRICED_TOKENS_FLOOR_KEY)
}

// why(invariant): the same once-only Codex rebuild for migration 0264, whose rows before it read zero unpriced records, so a day whose only unpriced usage raised credits with no tokens is flagged too.
export function advanceUnpricedRecordsHandoff(db: Db): Promise<UnpricedTokensHandoffState> {
  return advanceCodexRebuild(db, UNPRICED_RECORDS_HANDOFF_KEY, '0264: unpriced records in the rollup')
}

async function advanceCodexRebuild(db: Db, key: string, reason: string, floorKey?: string): Promise<UnpricedTokensHandoffState> {
  return await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`)
    const [row] = [
      ...(await tx.execute<{ value: string; age_minutes: number }>(sql`
        SELECT value, (EXTRACT(EPOCH FROM (now() - updated_at)) / 60)::float8 AS age_minutes
          FROM kv_store WHERE mount = 'usage-rollup' AND key = ${key}`)),
    ]
    // why(invariant): kept in the transaction that says done, so a stopped worker can't leave a later floor to be kept instead.
    const keepFloor = async () => {
      if (!floorKey) return
      await tx.execute(sql`
        INSERT INTO kv_store (mount, key, value) VALUES ('usage-rollup', ${floorKey}, (${PROVIDER_ARCHIVE_FLOOR_SQL})::text)
        ON CONFLICT (mount, key) DO NOTHING`)
    }
    const save = async (v: UnpricedTokensHandoffState) => {
      await tx.execute(sql`
        INSERT INTO kv_store (mount, key, value) VALUES ('usage-rollup', ${key}, ${v})
        ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`)
      if (v === 'done') await keepFloor()
    }

    if (!row) {
      await save('armed')
      return 'armed'
    }
    if (row.value === 'done') {
      await keepFloor()
      return 'done'
    }

    if (row.value === 'armed') {
      if (row.age_minutes < CACHE_READS_ARM_MINUTES) return 'armed'
      const [first] = [
        ...(await tx.execute<{ day: string | null }>(sql`
          SELECT MIN(day)::text AS day FROM usage_rollup_daily WHERE tool = ${CODEX_TOOL} AND day <= usage_today()`)),
      ]
      if (!first?.day) {
        await save('done')
        return 'done'
      }
      await tx.execute(sql`
        SELECT request_rollup_rebuild(
          ${key}, NULL, ${first.day}::date, usage_today(), ${CODEX_TOOL}, ${reason})`)
      await save('rebuild')
      return 'rebuild'
    }

    const [r] = [
      ...(await tx.execute<{ pending: boolean }>(sql`
        SELECT EXISTS (SELECT 1 FROM usage_rollup_rebuild WHERE dedupe_key = ${key}) AS pending`)),
    ]
    if (r!.pending) return 'rebuild'
    await save('done')
    return 'done'
  })
}
