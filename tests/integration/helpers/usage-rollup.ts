import { sql } from 'drizzle-orm'
import { runUsageRollup } from '../../../server/workers/usage-rollup'
import { drainUnitDirty } from '../../../server/usage/usage-unit-daily'
import type { TestDb } from './db'

const MAX_PASSES = 50

export async function buildUsageRollup(db: TestDb['db']): Promise<void> {
  await ageSourceWrites(db)
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const result = await runUsageRollup(db)
    if (result.backfillComplete) {
      for (let drain = 0; drain < MAX_PASSES; drain++) {
        if (!(await drainUnitDirty(db)).remaining) return
      }
      throw new Error(`usage_unit_daily did not finish within ${MAX_PASSES} passes`)
    }
  }
  throw new Error(`usage rollup backfill did not complete within ${MAX_PASSES} passes`)
}

async function ageSourceWrites(db: TestDb['db']): Promise<void> {
  const back = sql`interval '10 minutes'`
  await db.execute(sql`UPDATE attribution_record SET ts_recorded = ts_recorded - ${back}`)
  await db.execute(sql`UPDATE actual_spend SET pulled_at = pulled_at - ${back}`)
  await db.execute(sql`UPDATE provider_usage_fact SET pulled_at = pulled_at - ${back}`)
  await db.execute(sql`UPDATE reconciliation_record SET computed_at = computed_at - ${back}`)
  await db.execute(sql`UPDATE unaccounted_usage
      SET computed_at = computed_at - ${back},
          tagged_at = tagged_at - ${back}`)
}

export async function rebuildUsageRollup(db: TestDb['db']): Promise<void> {
  await db.execute(sql`DELETE FROM usage_rollup_daily`)
  await db.execute(sql`DELETE FROM usage_session_daily`)
  await db.execute(sql`DELETE FROM worker_run WHERE worker_name = 'usage-rollup'`)
  await db.execute(sql`DELETE FROM kv_store WHERE mount = 'usage-rollup'`)
  await buildUsageRollup(db)
}
