import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'

type Db = PostgresJsDatabase<typeof schema>

// why(invariant): one kv row walks the repair of migration 0235 through its steps; readers show the unit split only once it reads 'done'.
export const CACHE_READS_HANDOFF_KEY = 'cache-reads-0235'
export const CACHE_READS_REPAIR_DAYS = 100
// why(invariant): longer than any worker run of the previous revision can last (the run-worker gateway cuts a call near 120 s), so nothing running the old token rules is left when the repair is queued.
export const CACHE_READS_ARM_MINUTES = 15
// why(invariant): the wait for the remainders also sees requests the repair did not make; one that keeps failing must not hide the split for good.
export const CACHE_READS_RECOMPUTE_MAX_HOURS = 24

export type CacheReadsHandoffState = 'armed' | 'recompute' | 'rebuild' | 'done'

// why(invariant): the repair is queued by the new code's own scheduled run, never by the migration. Migrations run as the new revision boots while the old one still serves, and old code would drain a queued repair with the old token rules and leave nothing to show it.
// why(invariant): the steps run in order across runs: armed, then the provider remainders are worked out again, and only when none from the handoff's day or before is left does the rollup rebuild start, so the rebuild reads corrected remainders.
export async function advanceCacheReadsHandoff(db: Db): Promise<CacheReadsHandoffState> {
  return await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${CACHE_READS_HANDOFF_KEY}))`)
    const [row] = [
      ...(await tx.execute<{ value: string; age_minutes: number }>(sql`
        SELECT value, (EXTRACT(EPOCH FROM (now() - updated_at)) / 60)::float8 AS age_minutes
          FROM kv_store WHERE mount = 'usage-rollup' AND key = ${CACHE_READS_HANDOFF_KEY}`)),
    ]
    const save = async (v: string) => {
      await tx.execute(sql`
        INSERT INTO kv_store (mount, key, value) VALUES ('usage-rollup', ${CACHE_READS_HANDOFF_KEY}, ${v})
        ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`)
    }

    if (!row) {
      await save('armed')
      return 'armed'
    }
    const { value, age_minutes: age } = row
    if (value === 'done') return 'done'

    if (value === 'armed') {
      if (age < CACHE_READS_ARM_MINUTES) return 'armed'
      await tx.execute(sql`
        INSERT INTO unaccounted_recompute_request (teammate_id, first_day, last_day, requested_at)
        SELECT teammate_id, MIN(day), MAX(day), statement_timestamp()
          FROM unaccounted_usage
         WHERE day >= usage_today() - ${CACHE_READS_REPAIR_DAYS}::int AND day <= usage_today()
         GROUP BY teammate_id
        ON CONFLICT (teammate_id) DO UPDATE SET
          first_day = LEAST(unaccounted_recompute_request.first_day, EXCLUDED.first_day),
          last_day = GREATEST(unaccounted_recompute_request.last_day, EXCLUDED.last_day),
          requested_at = GREATEST(unaccounted_recompute_request.requested_at + interval '1 microsecond', statement_timestamp())`)
      const [d] = [...(await tx.execute<{ day: string }>(sql`SELECT usage_today()::text AS day`))]
      await save(`recompute:${d!.day}`)
      return 'recompute'
    }

    if (value.startsWith('recompute:')) {
      const since = value.slice('recompute:'.length)
      // why(invariant): a later request for the same person widens the queued span and keeps its earlier first day, so a span starting on or before the handoff's day may still hold the repair's days.
      const [left] = [
        ...(await tx.execute<{ pending: boolean; rows: boolean }>(sql`
          SELECT EXISTS (SELECT 1 FROM unaccounted_recompute_request WHERE first_day <= ${since}::date) AS pending,
                 EXISTS (SELECT 1 FROM usage_rollup_daily WHERE day <= usage_today()) AS rows`)),
      ]
      if (left!.pending && age < CACHE_READS_RECOMPUTE_MAX_HOURS * 60) return 'recompute'
      if (!left!.rows) {
        await save('done')
        return 'done'
      }
      await tx.execute(sql`
        SELECT request_rollup_rebuild(
          ${CACHE_READS_HANDOFF_KEY}, NULL,
          GREATEST((SELECT MIN(day) FROM usage_rollup_daily WHERE day <= usage_today()), usage_today() - ${CACHE_READS_REPAIR_DAYS}::int),
          usage_today(), NULL, '0235: cache-read tokens apart in the rollup')`)
      await save('rebuild')
      return 'rebuild'
    }

    const [r] = [
      ...(await tx.execute<{ pending: boolean }>(sql`
        SELECT EXISTS (SELECT 1 FROM usage_rollup_rebuild WHERE dedupe_key = ${CACHE_READS_HANDOFF_KEY}) AS pending`)),
    ]
    if (r!.pending) return 'rebuild'
    await save('done')
    return 'done'
  })
}
