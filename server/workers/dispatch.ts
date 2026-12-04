import { createError } from 'h3'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { Sql } from 'postgres'
import type * as schema from '../../drizzle/schema'
import { acquireWorkerDispatchLock } from './dispatch-lock'
import type { WorkerEntry, WorkerRunContext } from './registry'
import { reapStaleWorkerRuns, recordWorkerRunStart, recordWorkerRunOutcome } from './run-health'
import { isWorkerEnabled } from './enablement'
import { isPreviewOn } from '../db/preview-features'
import { retireUnofferedPreviews } from '../preview/retire'
import { consola } from 'consola'

type Db = PostgresJsDatabase<typeof schema> & { $client: Sql }

export interface WorkerDispatchResult {
  worker: string
  duration_ms: number
  result: unknown
  skipped?: boolean
}

export async function dispatchWorker(
  db: Db,
  entry: WorkerEntry,
  opts?: WorkerRunContext['opts'],
  onRunStart?: (runId: string) => void,
): Promise<WorkerDispatchResult> {
  const lock = await acquireWorkerDispatchLock(db, entry.name)
  if (!lock.acquired) {
    throw createError({
      statusCode: 409,
      statusMessage: 'Conflict',
      data: {
        type: 'https://tokenscope.example.com/errors/worker-already-running',
        title: 'Worker already running',
        status: 409,
        detail: `Worker '${entry.name}' is already being dispatched; this dispatch is a no-op.`,
      },
    })
  }

  try {
    try {
      await retireUnofferedPreviews(db)
    } catch (err) {
      consola.warn('[dispatch] could not switch off a preview that is no longer offered:', err instanceof Error ? err.message : err)
    }
    if (entry.preview && !(await isPreviewOn(db, entry.preview))) {
      return { worker: entry.name, duration_ms: 0, result: { skipped: true, reason: 'preview-off' }, skipped: true }
    }

    if (!(await isWorkerEnabled(db, entry.name))) {
      const skippedRunId = await recordWorkerRunStart(db, entry.name)
      if (skippedRunId) {
        await recordWorkerRunOutcome(db, skippedRunId, {
          status: 'skipped',
          durationMs: 0,
          result: { skipped: true, reason: 'disabled-by-admin' },
        })
      }
      return { worker: entry.name, duration_ms: 0, result: { skipped: true, reason: 'disabled-by-admin' }, skipped: true }
    }

    await reapStaleWorkerRuns(db)

    const startedAt = Date.now()
    const runId = await recordWorkerRunStart(db, entry.name)
    if (runId) onRunStart?.(runId)

    let result: unknown
    try {
      result = await entry.run(db, { runId, opts })
    } catch (err) {
      const durationMs = Date.now() - startedAt
      await recordWorkerRunOutcome(db, runId, {
        status: 'failure',
        durationMs,
        error: err instanceof Error ? err.message : String(err),
      })
      throw err
    }

    const durationMs = Date.now() - startedAt
    await recordWorkerRunOutcome(db, runId, {
      status: 'success',
      durationMs,
      rowsAffected: extractRowsAffected(result),
      result,
    })

    return { worker: entry.name, duration_ms: durationMs, result }
  } finally {
    await lock.release()
  }
}

export function extractRowsAffected(result: unknown): number | null {
  if (!result || typeof result !== 'object') return null
  const r = result as Record<string, unknown>
  for (const key of ['attributionRowsWritten', 'rowsAffected', 'rowsWritten', 'alertsDispatched', 'itemsEmitted']) {
    const v = r[key]
    if (typeof v === 'number' && Number.isFinite(v)) return v
  }
  return null
}
