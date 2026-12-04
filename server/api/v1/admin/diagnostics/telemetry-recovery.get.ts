import { defineEventHandler } from 'h3'
import { z } from 'zod'
import { sql } from 'drizzle-orm'
import { getValidated } from '../../../../utils/validated-body'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'

const Query = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(10),
})

interface Row extends Record<string, unknown> {
  id: string
  status: string
  kind: 'operator' | 'scheduled'
  lookback_days: number
  instance_count: number
  cursor_index: number
  instances_processed: number
  rows_written: number
  errors: number
  reason: string | null
  error: string | null
  requested_by_email: string | null
  requested_at: string
  started_at: string | null
  finished_at: string | null
}

export default defineEventHandler(async (event) => {
  const session = await requireRole(event, 'admin')
  const { limit } = await getValidated(event, Query)

  const regionClause =
    session.role === 'admin'
      ? sql`AND EXISTS (
          SELECT 1 FROM instance_attestation ia JOIN teammate t ON t.id = ia.teammate_id
           WHERE ia.instance_id = ANY(r.instance_ids) AND t.region_id = ${session.regionId}::uuid
        )`
      : sql``

  return withRequestRls(event, async (db) => {
    const rows = await db.execute<Row>(sql`
      SELECT r.id::text                        AS id,
             r.status                          AS status,
             r.kind                            AS kind,
             r.lookback_days                   AS lookback_days,
             cardinality(r.instance_ids)       AS instance_count,
             r.cursor_index                    AS cursor_index,
             r.instances_processed             AS instances_processed,
             r.rows_written                    AS rows_written,
             r.errors                          AS errors,
             r.reason                          AS reason,
             r.error                           AS error,
             t.email                           AS requested_by_email,
             r.requested_at::text              AS requested_at,
             r.started_at::text                AS started_at,
             r.finished_at::text               AS finished_at
        FROM telemetry_recovery_request r
        LEFT JOIN teammate t ON t.id = r.requested_by
       WHERE TRUE
         ${regionClause}
       ORDER BY r.requested_at DESC
       LIMIT ${limit}
    `)

    const requests = [...rows].map((r) => {
      const total = Number(r.instance_count) || 0
      const done = Number(r.cursor_index) || 0
      return {
        id: r.id,
        status: r.status,
        kind: r.kind,
        lookbackDays: Number(r.lookback_days),
        instanceCount: total,
        instancesProcessed: done,
        percentComplete: total > 0 ? Math.round((done / total) * 100) : 0,
        rowsWritten: Number(r.rows_written),
        errors: Number(r.errors),
        reason: r.reason,
        error: r.error,
        requestedByEmail: r.requested_by_email,
        requestedAt: r.requested_at,
        startedAt: r.started_at,
        finishedAt: r.finished_at,
      }
    })

    const [busy] = await db.execute<{ in_flight: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1 FROM telemetry_recovery_request
         WHERE kind = 'operator' AND status IN ('pending', 'running')
      ) AS in_flight
    `)

    return {
      requests,
      inFlight: Boolean(busy?.in_flight),
    }
  })
})
