// why(rbac): moving people between regions is an org-wide act, so only a platform-admin may send it, the same as the single move.
import { createError, getHeader } from 'h3'
import { readValidated } from '../../../../utils/validated-body'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { reassignTeammateRegion } from '../../../../db/reassign-teammate-region'
import { withStatementLimit, ADMIN_INLINE_STATEMENT_LIMIT_MS } from '../../../../db/statement-limit'
import { BULK_PLACE_MAX } from '../../../../../shared/people/bulk-move'
import { defineDecisionWritingHandler } from '../../../../reconciliation/open-decisions-refresh'
import { clientAddress } from '../../../../utils/client-address'

const Body = z.object({
  teammate_ids: z.array(z.string().uuid()).min(1).max(BULK_PLACE_MAX),
  region_id: z.string().uuid(),
})

export interface BulkRegionOutcome {
  teammate_id: string
  status: 'moved' | 'noop' | 'failed'
  previous_region_id?: string
  reason?: string
  status_code?: number
}

function isPerIdRefusal(err: unknown): boolean {
  const status = (err as { statusCode?: unknown })?.statusCode
  return typeof status === 'number' && status >= 400 && status < 500
}

function refusalDetail(err: unknown): string {
  const e = err as { data?: { detail?: string }; statusMessage?: string }
  return e?.data?.detail ?? e?.statusMessage ?? 'Region move refused.'
}

export default defineDecisionWritingHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)

  const body = await readValidated(event, Body)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null
  const ids = [...new Set(body.teammate_ids)]
  const batchId = randomUUID()

  return await withRequestRls(event, async (tx) => {
    const regionRows = await tx.execute<{ id: string }>(
      sql`SELECT id::text AS id FROM region WHERE id = ${body.region_id}::uuid LIMIT 1`,
    )
    if ([...regionRows].length === 0) {
      throw createError({
        statusCode: 422,
        statusMessage: 'region_id must reference a region that exists',
        data: {
          type: 'https://tokenscope.example.com/errors/unprocessable',
          title: 'Unprocessable',
          status: 422,
          detail: 'region_id must reference a region that exists.',
        },
      })
    }

    // why(perf): a 200-person batch runs many statements in one transaction; the limit bounds each one.
    const results = await withStatementLimit(tx, ADMIN_INLINE_STATEMENT_LIMIT_MS, async () => {
      const out: BulkRegionOutcome[] = []
      for (const teammateId of ids) {
        try {
          const outcome = await tx.transaction(async (sp): Promise<BulkRegionOutcome> => {
            // why(rbac): lock the row before reading its region, so a concurrent move cannot slip between this check and the move.
            const current = await sp.execute<{ region_id: string }>(sql`
              SELECT region_id::text AS region_id FROM teammate WHERE id = ${teammateId}::uuid LIMIT 1
              FOR NO KEY UPDATE
            `)
            const here = [...current][0]
            if (here && here.region_id === body.region_id) {
              return { teammate_id: teammateId, status: 'noop', previous_region_id: here.region_id }
            }
            const moved = await reassignTeammateRegion(sp as never, {
              teammateId,
              regionId: body.region_id,
              caller: { teammateId: caller.teammateId },
              demoReaders: event.context.sharedDemoReaders,
              batchId,
              ipAddress: ip,
              userAgent: ua,
            })
            return { teammate_id: teammateId, status: 'moved', previous_region_id: moved.previousRegionId }
          })
          out.push(outcome)
        } catch (err) {
          if (!isPerIdRefusal(err)) throw err
          out.push({
            teammate_id: teammateId,
            status: 'failed',
            reason: refusalDetail(err),
            status_code: (err as { statusCode: number }).statusCode,
          })
        }
      }
      return out
    })

    return {
      batch_id: batchId,
      region_id: body.region_id,
      moved: results.filter((r) => r.status === 'moved').length,
      noop: results.filter((r) => r.status === 'noop').length,
      failed: results.filter((r) => r.status === 'failed').length,
      results,
    }
  })
})
