import { sql } from 'drizzle-orm'
import { consola } from 'consola'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { INGEST_ONLY_USAGE_TOOLS } from '../../shared/usage/surface'
import { laneListSql } from '../../shared/usage/vendor'
import { reconcileUnaccountedUsage } from '../usage/unaccounted-reconciliation'
import { peopleSettings, writeRestOfDaySql } from '../m365/people'

type Db = PostgresJsDatabase<typeof schema>

export const FIRST_USE_STATEMENT_LIMIT_MS = 15_000
export const FIRST_USE_RETRY_MS = 5 * 60_000

type Fact = 'signed_in_at' | 'device_confirmed_at'

async function setFact(tx: Db, teammateId: string, fact: Fact): Promise<{ alreadyBrokeDown: boolean } | null> {
  const column = fact === 'signed_in_at' ? sql`signed_in_at` : sql`device_confirmed_at`
  const rows = await tx.execute<{ already: boolean }>(sql`
    UPDATE teammate t
       SET ${column} = now()
      FROM (
        SELECT id, signed_in_at, device_confirmed_at
          FROM teammate
         WHERE id = ${teammateId}::uuid
           FOR UPDATE
      ) before
     WHERE t.id = before.id
       AND before.${column} IS NULL
       AND NOT t.provisional
    RETURNING (before.signed_in_at IS NOT NULL OR before.device_confirmed_at IS NOT NULL) AS already`)
  const row = [...rows][0]
  return row ? { alreadyBrokeDown: row.already } : null
}

async function makeDaysTaggable(tx: Db, teammateId: string): Promise<void> {
  const [span] = [
    ...(await tx.execute<{ first_day: string | null; last_day: string | null }>(sql`
      SELECT MIN(day)::text AS first_day, MAX(day)::text AS last_day
        FROM v_teammate_usage_daily
       WHERE teammate_id = ${teammateId}::uuid
         AND tool NOT IN (${laneListSql(INGEST_ONLY_USAGE_TOOLS)})`)),
  ]
  if (span?.first_day && span.last_day) {
    await reconcileUnaccountedUsage(tx, {
      teammateId,
      startDate: span.first_day,
      endDate: span.last_day,
      sweepDismissals: false,
    })
  }
  const [m365] = [
    ...(await tx.execute<{ any: boolean }>(sql`SELECT EXISTS (SELECT 1 FROM m365_person_day WHERE teammate_id = ${teammateId}::uuid) AS any`)),
  ]
  if (!span?.first_day && !m365?.any) return
  if (m365?.any) {
    await tx.execute(writeRestOfDaySql(sql`SELECT teammate_id, day FROM m365_person_day WHERE teammate_id = ${teammateId}::uuid`))
    const { fetchDial } = await peopleSettings(tx)
    await tx.execute(sql`
      INSERT INTO m365_detail_fetch (teammate_id, day, state, day_credits, ms_user_ids)
      SELECT pd.teammate_id, pd.day, 'pending', pd.credits, m.ids
        FROM m365_person_day pd
        JOIN (SELECT teammate_id, array_agg(ms_user_id ORDER BY ms_user_id) AS ids FROM m365_person_map
               WHERE teammate_id = ${teammateId}::uuid GROUP BY teammate_id) m ON m.teammate_id = pd.teammate_id
       WHERE pd.teammate_id = ${teammateId}::uuid AND pd.credits >= ${fetchDial}
      ON CONFLICT (teammate_id, day) DO NOTHING`)
  }
  await tx.execute(sql`
    INSERT INTO usage_rollup_refresh (teammate_id, requested_at)
    VALUES (${teammateId}::uuid, statement_timestamp())
    ON CONFLICT (teammate_id) DO UPDATE SET requested_at = GREATEST(usage_rollup_refresh.requested_at + interval '1 microsecond', statement_timestamp())`)
}

async function mark(tx: Db, teammateId: string, fact: Fact): Promise<boolean> {
  const set = await setFact(tx, teammateId, fact)
  if (!set) return false
  if (!set.alreadyBrokeDown) {
    await tx.execute(sql.raw(`SET LOCAL statement_timeout = ${FIRST_USE_STATEMENT_LIMIT_MS}`))
    await makeDaysTaggable(tx, teammateId)
    await tx.execute(sql`SET LOCAL statement_timeout TO DEFAULT`)
  }
  return true
}

export async function markDeviceConfirmed(tx: Db, teammateId: string): Promise<boolean> {
  return mark(tx, teammateId, 'device_confirmed_at')
}

export async function markSignedIn(db: Db, teammateId: string): Promise<boolean> {
  return db.transaction((tx) => mark(tx as unknown as Db, teammateId, 'signed_in_at'))
}

export async function markSignedInBestEffort(db: Db, teammateId: string): Promise<void> {
  const retryAt = retryAfter.get(teammateId)
  if (retryAt !== undefined && Date.now() < retryAt) return
  try {
    await markSignedIn(db, teammateId)
    retryAfter.delete(teammateId)
  } catch (err) {
    retryAfter.set(teammateId, Date.now() + FIRST_USE_RETRY_MS)
    consola.error(
      `[first-use] could not record the first sign-in of teammate ${teammateId}; ` +
        `trying again in ${FIRST_USE_RETRY_MS / 60_000} minutes`,
      err,
    )
  }
}

const retryAfter = new Map<string, number>()

export function resetFirstUseRetries(): void {
  retryAfter.clear()
}
