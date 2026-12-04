import { sql, type SQL } from 'drizzle-orm'
import { consola } from 'consola'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { reconcileUnaccountedUsage } from './unaccounted-reconciliation'

type Db = PostgresJsDatabase<typeof schema>

export const MAX_RECOMPUTE_PER_RUN = 50

interface RequestRow extends Record<string, unknown> {
  teammate_id: string
  first_day: string
  last_day: string
  requested_at: string
}

export async function queueUnaccountedRecompute(
  tx: { execute: (query: SQL) => PromiseLike<unknown> },
  teammateId: string,
  firstDay: string,
  lastDay: string,
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO unaccounted_recompute_request (teammate_id, first_day, last_day, requested_at)
    VALUES (${teammateId}::uuid, ${firstDay}::date, ${lastDay}::date, statement_timestamp())
    ON CONFLICT (teammate_id) DO UPDATE SET
      first_day = LEAST(unaccounted_recompute_request.first_day, EXCLUDED.first_day),
      last_day = GREATEST(unaccounted_recompute_request.last_day, EXCLUDED.last_day),
      requested_at = GREATEST(unaccounted_recompute_request.requested_at + interval '1 microsecond', statement_timestamp())
  `)
}

async function recompute(db: Db, req: RequestRow): Promise<void> {
  await reconcileUnaccountedUsage(db, {
    startDate: req.first_day,
    endDate: req.last_day,
    teammateId: req.teammate_id,
    sweepDismissals: false,
  })
}

async function readRequests(db: Db, teammateId: string | null, limit: number): Promise<RequestRow[]> {
  const rows = await db.execute<RequestRow>(sql`
    SELECT teammate_id::text AS teammate_id,
           to_char(first_day, 'YYYY-MM-DD') AS first_day,
           to_char(last_day, 'YYYY-MM-DD') AS last_day,
           requested_at::text AS requested_at
      FROM unaccounted_recompute_request
     WHERE ${teammateId === null ? sql`TRUE` : sql`teammate_id = ${teammateId}::uuid`}
     ORDER BY requested_at
     LIMIT ${limit}
  `)
  return [...rows]
}

export async function recomputeQueuedSpan(db: Db, teammateId: string): Promise<void> {
  try {
    const [req] = await readRequests(db, teammateId, 1)
    if (req) await recompute(db, req)
  } catch (e) {
    consola.error('[unaccounted-recompute] immediate recompute failed; the usage-reconciliation worker will retry it', e)
  }
}

export interface RecomputeDrainResult {
  drained: number
  failed: number
}

export async function drainUnaccountedRecomputeRequests(
  db: Db,
  opts: { max?: number } = {},
): Promise<RecomputeDrainResult> {
  const requests = await readRequests(db, null, opts.max ?? MAX_RECOMPUTE_PER_RUN)
  let drained = 0
  let failed = 0
  for (const req of requests) {
    try {
      await recompute(db, req)
      await db.execute(sql`
        DELETE FROM unaccounted_recompute_request
         WHERE teammate_id = ${req.teammate_id}::uuid
           AND requested_at = ${req.requested_at}::timestamptz
      `)
      drained++
    } catch (e) {
      failed++
      consola.error('[unaccounted-recompute] recompute failed; the request stays queued', e)
    }
  }
  return { drained, failed }
}
