import { sql } from 'drizzle-orm'
import { teammateRowsSql } from '../complete-spend'
import { rollupLive } from '../m365-lane'
import { sourceWritesSql } from '../source-writes'
import type { SpendTx } from './core'

// why(invariant): the rollup keeps every settled day, retired ones included, so its first day is the person's first while it is current; when it is not, the ledger is asked.
export async function spendFirstDay(tx: SpendTx, teammateId: string, rollupCurrent: { untilIso: string } | true): Promise<string | null> {
  if (rollupCurrent === true) {
    const rows = await tx.execute<{ day: string | null }>(sql`
      SELECT MIN(r.day)::text AS day FROM ${rollupLive} r WHERE r.teammate_id = ${teammateId}::uuid`)
    return [...rows][0]?.day ?? null
  }
  const ledger = teammateRowsSql(teammateId, { startIso: '1970-01-01T00:00:00.000Z', endIso: rollupCurrent.untilIso })
  const rows = await tx.execute<{ day: string | null }>(sql`
    SELECT MIN((u.ts_event AT TIME ZONE 'UTC')::date)::text AS day FROM ${ledger.rows} u WHERE ${ledger.where}`)
  return [...rows][0]?.day ?? null
}

// why(perf): the person's first day of all, never too late, in one statement for the common case: the rollup's first day, and whether any source the rollup reads holds an earlier one it has not taken in; only then is the ledger asked.
export async function spendFirstDayEver(tx: SpendTx, teammateId: string, untilIso: string): Promise<string | null> {
  const written = sourceWritesSql({
    since: sql`'-infinity'::timestamptz`,
    teammateId,
    days: { from: sql`'-infinity'::date`, toInclusive: sql`(SELECT COALESCE(day - 1, ${untilIso.slice(0, 10)}::date) FROM rolled)` },
  })
  const [row] = [...await tx.execute<{ rolled: string | null; earlier: string | null }>(sql`
    WITH rolled AS MATERIALIZED (SELECT MIN(r.day) AS day FROM ${rollupLive} r WHERE r.teammate_id = ${teammateId}::uuid)
    SELECT rolled.day::text AS rolled, (SELECT MIN(w.day)::text FROM (${written}) w) AS earlier FROM rolled`)]
  const rolled = row?.rolled ?? null
  if (!row?.earlier) return rolled
  // why(invariant): a source may hold a row the ledger does not count, so the ledger names the day.
  return (await spendFirstDay(tx, teammateId, { untilIso: rolled === null ? untilIso : `${rolled}T00:00:00.000Z` })) ?? rolled
}
