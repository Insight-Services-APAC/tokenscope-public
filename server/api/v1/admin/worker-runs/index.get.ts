import { defineEventHandler } from 'h3'
import { getValidated } from '../../../../utils/validated-body'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { deriveRunWarnings } from '../../../../reconciliation/run-warnings'
import { previewSwitches, visibleWorkerSql } from '../../../../db/preview-features'
import { hiddenWorkerNames } from '../../../../workers/registry'
import { redactHiddenWorkers } from '../../../../workers/registry-visibility'

const Query = z.object({
  limit: z.coerce.number().int().positive().max(200).default(50),
  offset: z.coerce.number().int().nonnegative().default(0),
  worker: z.string().max(120).optional(),
  status: z.enum(['running', 'success', 'failure']).optional(),
  summary: z.literal('24h').optional(),
})

interface SummaryRow extends Record<string, unknown> {
  worker_name: string
  runs: number
  p50_ms: number | null
  max_ms: number | null
  busy_ms: number
}

interface Row extends Record<string, unknown> {
  id: string
  worker_name: string
  status: string
  started_at: string
  finished_at: string | null
  duration_ms: number | null
  rows_affected: number | null
  has_error: boolean
  result: unknown
}

export default defineEventHandler(async (event) => {
  await requireRole(event, 'admin')
  const query = await getValidated(event, Query)

  if (query.summary) {
    const summaryRows = await withRequestRls(event, async (tx) => {
      const visible = visibleWorkerSql(sql`wr.worker_name`, hiddenWorkerNames(await previewSwitches(tx)))
      const rows = await tx.execute<SummaryRow>(sql`
        SELECT wr.worker_name,
               COUNT(*)::int AS runs,
               ROUND(percentile_cont(0.5) WITHIN GROUP (
                 ORDER BY COALESCE(wr.duration_ms,
                   EXTRACT(EPOCH FROM (wr.finished_at - wr.started_at)) * 1000)
               ))::int AS p50_ms,
               MAX(COALESCE(wr.duration_ms,
                 EXTRACT(EPOCH FROM (wr.finished_at - wr.started_at)) * 1000))::int AS max_ms,
               COALESCE(SUM(COALESCE(wr.duration_ms,
                 EXTRACT(EPOCH FROM (wr.finished_at - wr.started_at)) * 1000)), 0)::int AS busy_ms
        FROM worker_run wr
        WHERE wr.started_at >= NOW() - INTERVAL '24 hours'
          AND ${visible}
          AND wr.finished_at IS NOT NULL
          AND wr.status IN ('success', 'failure')
        GROUP BY wr.worker_name
        ORDER BY wr.worker_name
      `)
      return [...rows]
    })
    return {
      summary: summaryRows.map((r) => ({
        workerName: r.worker_name,
        runs: r.runs,
        p50Ms: r.p50_ms,
        maxMs: r.max_ms,
        busyMs: r.busy_ms,
      })),
    }
  }

  const workerClause = query.worker ? sql`AND wr.worker_name = ${query.worker}` : sql``
  const statusClause = query.status ? sql`AND wr.status = ${query.status}` : sql``

  const { rows, total, hidden } = await withRequestRls(event, async (tx) => {
    const hidden = hiddenWorkerNames(await previewSwitches(tx))
    const visible = visibleWorkerSql(sql`wr.worker_name`, hidden)
    const dataRows = await tx.execute<Row>(sql`
      SELECT wr.id::text AS id,
             wr.worker_name,
             wr.status,
             wr.started_at,
             wr.finished_at,
             wr.duration_ms,
             wr.rows_affected,
             (wr.error IS NOT NULL) AS has_error,
             wr.result
      FROM worker_run wr
      WHERE TRUE
        AND ${visible}
        ${workerClause}
        ${statusClause}
      ORDER BY wr.started_at DESC, wr.id DESC
      LIMIT ${query.limit} OFFSET ${query.offset}
    `)
    const countRows = await tx.execute<{ total: string }>(sql`
      SELECT COUNT(*)::text AS total
      FROM worker_run wr
      WHERE TRUE
        AND ${visible}
        ${workerClause}
        ${statusClause}
    `)
    return { rows: [...dataRows], total: Number([...countRows][0]?.total ?? 0), hidden }
  })

  return {
    runs: rows.map((r) => ({
      id: r.id,
      worker: r.worker_name,
      status: r.status,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      durationMs: r.duration_ms,
      rowsAffected: r.rows_affected,
      hasError: r.has_error,
      warnings: deriveRunWarnings(redactHiddenWorkers(r.result, hidden)),
    })),
    total,
    limit: query.limit,
    offset: query.offset,
  }
})
