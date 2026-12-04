import { createError, getHeader } from 'h3'
import { readValidated } from '../../../../utils/validated-body'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { requireRole, requireRegionScope } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { BULK_PLACE_MAX } from '../../../../../shared/people/bulk-move'
import { withStatementLimit, ADMIN_INLINE_STATEMENT_LIMIT_MS } from '../../../../db/statement-limit'
import { placeTeammate, assertCostOwningTarget, REHOME_REMOVED_DETAIL } from '../../../../db/place-teammate'
import { defineDecisionWritingHandler } from '../../../../reconciliation/open-decisions-refresh'
import { clientAddress } from '../../../../utils/client-address'


const Body = z
  .object({
    teammate_ids: z.array(z.string().uuid()).min(1).max(BULK_PLACE_MAX),
    org_unit_id: z.string().uuid(),
    rehome: z.unknown().optional(),
  })
  .refine((d) => d.rehome === undefined, { message: REHOME_REMOVED_DETAIL })

export interface BulkPlaceOutcome {
  teammate_id: string
  status: 'placed' | 'noop' | 'failed'
  previous_org_unit_id?: string
  reason?: string
  status_code?: number
}

function isPerIdRefusal(err: unknown): boolean {
  const status = (err as { statusCode?: unknown })?.statusCode
  return typeof status === 'number' && status >= 400 && status < 500
}

export default defineDecisionWritingHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)

  const body = await readValidated(event, Body)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null
  const ids = [...new Set(body.teammate_ids)]
  const batchId = randomUUID()

  return await withRequestRls(event, async (tx) => {
    const unitRows = await tx.execute<{ region_id: string }>(sql`
      SELECT region_id::text AS region_id FROM org_unit WHERE id = ${body.org_unit_id}::uuid LIMIT 1
    `)
    const unit = [...unitRows][0]
    if (!unit) {
      throw createError({
        statusCode: 422,
        statusMessage: 'org_unit_id must reference an org unit that exists',
        data: {
          type: 'https://tokenscope.example.com/errors/unprocessable',
          title: 'Unprocessable',
          status: 422,
          detail: 'org_unit_id must reference an org unit that exists.',
        },
      })
    }
    await requireRegionScope(event, unit.region_id)
    await assertCostOwningTarget(tx, body.org_unit_id)

    // why(rbac): a 200-person batch holds row locks for its whole run; the limit bounds one statement, not the batch.
    const results = await withStatementLimit(tx, ADMIN_INLINE_STATEMENT_LIMIT_MS, async () => {
      const results: BulkPlaceOutcome[] = []
      for (const teammateId of ids) {
        try {
          const placed = await tx.transaction(async (sp) =>
            placeTeammate(event, sp as unknown as Parameters<typeof placeTeammate>[1], {
              teammateId,
              orgUnitId: body.org_unit_id,
              targetPolicy: 'cost-owning-only',
              caller: { teammateId: caller.teammateId },
              batchId,
              ipAddress: ip,
              userAgent: ua,
            }),
          )
          results.push({
            teammate_id: teammateId,
            status: placed.outcome,
            previous_org_unit_id: placed.previousOrgUnitId,
          })
        } catch (err) {
          if (!isPerIdRefusal(err)) throw err
          results.push({
            teammate_id: teammateId,
            status: 'failed',
            reason: refusalDetail(err),
            status_code: (err as { statusCode: number }).statusCode,
          })
        }
      }

      return results
    })

    return {
      batch_id: batchId,
      org_unit_id: body.org_unit_id,
      placed: results.filter((r) => r.status === 'placed').length,
      noop: results.filter((r) => r.status === 'noop').length,
      failed: results.filter((r) => r.status === 'failed').length,
      results,
    }
  })
})

function refusalDetail(err: unknown): string {
  const e = err as { data?: { detail?: string }; statusMessage?: string }
  return e?.data?.detail ?? e?.statusMessage ?? 'Placement refused.'
}
