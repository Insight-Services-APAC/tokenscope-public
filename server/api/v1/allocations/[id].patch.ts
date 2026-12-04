import { requestClock } from '../../../utils/request-clock'
import { defineEventHandler, createError, readValidatedBody, getHeader } from 'h3'
import { sql, eq, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { requireAuth } from '../../../auth/rbac'
import { isPlatformAdmin } from '../../../../shared/auth/roles'
import { allocationScopePredicate } from '../../../auth/allocation-scope'
import { assertSameOrigin } from '../../../auth/csrf'
import { withRequestRls } from '../../../db/request-rls'
import { requireUuidParam } from '../../../utils/require-uuid-param'
import {
  BudgetUsdSchema,
  EffectiveRangeSchema,
  MAX_LIVE_TOPUPS_PER_PROJECT,
  TopUpBudgetUsdSchema,
} from '../../../utils/allocation-validation'
import { advisoryXactLock } from '../../../db/advisory-lock'
import { lockProjectRowAt } from '../../../projects/last-manager'
import { translatePgConstraintError } from '../../../utils/pg-constraint-error'
import { allocation } from '../../../../drizzle/schema'
import { recordAuditEvent } from '../../../db/audit'
import { clientAddress } from '../../../utils/client-address'

const PatchBody = z.object({
  budget_usd: BudgetUsdSchema,
  effective: EffectiveRangeSchema,
})

export default defineEventHandler(async (event) => {
  const at = requestClock(event).now
  assertSameOrigin(event)
  const session = await requireAuth(event)
  const hasOrgRole =
    isPlatformAdmin(session.role) || session.role === 'manager' || session.role === 'admin'

  const id = requireUuidParam(event, 'id', 'allocation id')

  const body = await readValidatedBody(event, (data) => PatchBody.parse(data))
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const [scope] = await tx.execute<{ project_id: string }>(sql`
      SELECT scope_id::text AS project_id FROM allocation
      WHERE id = ${id}::uuid AND scope_type = 'project'
    `)
    const pmAt = scope ? await lockProjectRowAt(tx, scope.project_id, at) : at

    const selectBefore = (predicate: SQL) =>
      tx.execute<{
        id: string
        scope_type: string
        scope_id: string
        budget_usd: string
        effective: string
        allocation_kind: string
        teammate_id: string | null
      }>(sql`
        SELECT id::text AS id, scope_type, scope_id::text AS scope_id,
               budget_usd::text AS budget_usd, effective::text AS effective,
               allocation_kind, teammate_id::text AS teammate_id
        FROM allocation
        WHERE id = ${id}::uuid
          AND ${predicate}
        LIMIT 1
      `)
    const pmPredicate = sql`
      allocation.scope_type = 'project'
      AND EXISTS (
        SELECT 1 FROM project_assignment pa
        WHERE pa.project_id = allocation.scope_id
          AND pa.teammate_id = ${session.teammateId}::uuid
          AND pa.role = 'manager'
          AND pa.effective @> ${pmAt}::timestamptz
      )`
    let via: 'role' | 'project-manager' = 'project-manager'
    let beforeRow = hasOrgRole
      ? [...(await selectBefore(allocationScopePredicate('allocation')))][0]
      : undefined
    if (beforeRow) via = 'role'
    else beforeRow = [...(await selectBefore(pmPredicate))][0]
    if (!beforeRow) {
      // why(security): out-of-scope and missing ids both answer 404 so the id space is not an existence oracle.
      throw createError({ statusCode: 404, statusMessage: 'Allocation not found' })
    }
    if (beforeRow.teammate_id !== null) {
      throw createError({
        statusCode: 400,
        statusMessage: 'Per-developer caps are edited through POST /api/v1/allocations/{pool id}/split',
      })
    }

    if (beforeRow.allocation_kind === 'top-up') {
      const amount = TopUpBudgetUsdSchema.safeParse(body.budget_usd)
      if (!amount.success) {
        throw createError({ statusCode: 400, statusMessage: amount.error.issues[0]?.message ?? 'Invalid top-up amount' })
      }
      await tx.execute(advisoryXactLock('allocationTopup', beforeRow.scope_id))
      const [cap] = await tx.execute<{ becomes_live: boolean; others_live: number }>(sql`
        SELECT upper(${body.effective}::tstzrange) > ${at}::timestamptz AS becomes_live,
               (SELECT COUNT(*)::int FROM allocation
                 WHERE scope_type = 'project' AND scope_id = ${beforeRow.scope_id}::uuid
                   AND allocation_kind = 'top-up' AND upper(effective) > ${at}::timestamptz
                   AND id <> ${id}::uuid) AS others_live
      `)
      if (cap?.becomes_live && (cap.others_live ?? 0) >= MAX_LIVE_TOPUPS_PER_PROJECT) {
        throw createError({
          statusCode: 409,
          statusMessage: `This project already has ${MAX_LIVE_TOPUPS_PER_PROJECT} active top-ups, the most allowed. Let one end before extending this one.`,
        })
      }
    }

    const evt = await recordAuditEvent(tx, {
      eventType: 'allocation-updated',
      actorTeammateId: session.teammateId,
      subjectKind: 'allocation',
      subjectId: id,
      payload: {
        before: {
          budget_usd: beforeRow.budget_usd,
          effective: beforeRow.effective,
        },
        after: {
          budget_usd: body.budget_usd,
          effective: body.effective,
        },
        context: { scope_type: beforeRow.scope_type, scope_id: beforeRow.scope_id, via },
      },
      ipAddress: ip,
      userAgent: ua,
    })

    try {
      await tx
        .update(allocation)
        .set({
          budgetUsd: body.budget_usd,
          effective: body.effective,
          auditEventId: evt.id,
        })
        .where(eq(allocation.id, id))
      if (beforeRow.scope_type === 'project' && beforeRow.allocation_kind === 'baseline') {
        await tx.execute(sql`
          UPDATE allocation
          SET effective = ${body.effective}::tstzrange, audit_event_id = ${evt.id}::uuid
          WHERE scope_type = 'project' AND scope_id = ${beforeRow.scope_id}::uuid
            AND teammate_id IS NOT NULL AND allocation_kind = 'baseline'
            AND effective = ${beforeRow.effective}::tstzrange
            AND effective <> ${body.effective}::tstzrange
        `)
      }
    } catch (err: unknown) {
      translatePgConstraintError(err, {
        '23P01': {
          title: 'Budget period overlaps an existing allocation',
          detail:
            'Another allocation for the same scope already covers part of this effective range. Adjust the dates so the periods do not overlap.',
        },
      })
    }

    return {
      id,
      audit_event_id: evt.id,
      saved_at: new Date().toISOString(),
    }
  })
})
