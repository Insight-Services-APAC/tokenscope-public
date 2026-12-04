import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { eq, sql } from 'drizzle-orm'
import type * as schema from '../../drizzle/schema'
import { workerRun } from '../../drizzle/schema'

type Db = PostgresJsDatabase<typeof schema>

const ERROR_MAX = 500
const STALE_RUNNING_MINUTES = 180
const RESULT_MAX_BYTES = 64_000

export interface WorkerRunOutcome {
  status: 'success' | 'failure' | 'skipped'
  durationMs: number
  rowsAffected?: number | null
  error?: string | null
  result?: unknown
}

function safeResult(result: unknown): unknown {
  if (result == null) return null
  try {
    const s = JSON.stringify(result)
    return s.length > RESULT_MAX_BYTES ? { truncated: true, bytes: s.length } : result
  } catch {
    return { truncated: true, reason: 'unserialisable' }
  }
}

export async function recordWorkerRunStart(db: Db, workerName: string): Promise<string | null> {
  try {
    const [row] = await db
      .insert(workerRun)
      .values({ workerName, status: 'running' })
      .returning({ id: workerRun.id })
    return row?.id ?? null
  } catch {
    return null
  }
}

export async function reapStaleWorkerRuns(
  db: Db,
  opts: { olderThanMinutes?: number } = {},
): Promise<number> {
  const olderThanMinutes = opts.olderThanMinutes ?? STALE_RUNNING_MINUTES
  try {
    const rows = await db.execute<{ id: string }>(sql`
      UPDATE worker_run
         SET status = 'failure',
             finished_at = NOW(),
             error = ${'reaped: still running after ' + olderThanMinutes + ' minutes (wedged or killed mid-run)'}
       WHERE status = 'running'
         AND started_at < NOW() - (${olderThanMinutes} * INTERVAL '1 minute')
      RETURNING id::text AS id
    `)
    return rows.length
  } catch {
    return 0
  }
}

export async function recordWorkerRunOutcome(
  db: Db,
  runId: string | null,
  outcome: WorkerRunOutcome,
): Promise<void> {
  if (!runId) return
  try {
    await db
      .update(workerRun)
      .set({
        status: outcome.status,
        finishedAt: new Date(),
        durationMs: outcome.durationMs,
        rowsAffected: outcome.rowsAffected ?? null,
        error: outcome.error ? outcome.error.slice(0, ERROR_MAX) : null,
        result: safeResult(outcome.result),
      })
      .where(eq(workerRun.id, runId))
  } catch {
    // absent-ok: bookkeeping failure must never break the worker
  }
}
