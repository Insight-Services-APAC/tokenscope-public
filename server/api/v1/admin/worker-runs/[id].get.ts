import { defineEventHandler, getRouterParam, createError } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole } from '../../../../auth/rbac'
import { previewSwitches, visibleWorkerSql } from '../../../../db/preview-features'
import { hiddenWorkerNames } from '../../../../workers/registry'
import { redactHiddenWorkers } from '../../../../workers/registry-visibility'
import { withRequestRls } from '../../../../db/request-rls'
import { deriveRunWarnings } from '../../../../reconciliation/run-warnings'

interface Row extends Record<string, unknown> {
  id: string
  worker_name: string
  status: string
  started_at: string
  finished_at: string | null
  duration_ms: number | null
  rows_affected: number | null
  error: string | null
  result: unknown
}

export default defineEventHandler(async (event) => {
  await requireRole(event, 'platform-admin')
  const parsed = z.string().uuid().safeParse(getRouterParam(event, 'id'))
  if (!parsed.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid run id' })
  }

  const row = await withRequestRls(event, async (tx) => {
    const hidden = hiddenWorkerNames(await previewSwitches(tx))
    const visible = visibleWorkerSql(sql`worker_name`, hidden)
    const [r] = await tx.execute<Row>(sql`
      SELECT id::text AS id, worker_name, status, started_at, finished_at,
             duration_ms, rows_affected, error, result
      FROM worker_run WHERE id = ${parsed.data}::uuid AND ${visible}
    `)
    return r ? { ...r, result: redactHiddenWorkers(r.result, hidden) } : null
  })
  if (!row) {
    throw createError({ statusCode: 404, statusMessage: 'Run not found' })
  }

  return {
    id: row.id,
    worker: row.worker_name,
    status: row.status,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationMs: row.duration_ms,
    rowsAffected: row.rows_affected,
    error: row.error,
    result: row.result,
    warnings: deriveRunWarnings(row.result),
  }
})
