import { requestClock } from '../../../../utils/request-clock'
import { defineEventHandler, createError, readValidatedBody, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireAuth } from '../../../../auth/rbac'
import { allocationScopePredicate } from '../../../../auth/allocation-scope'
import { isPlatformAdmin } from '../../../../../shared/auth/roles'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { requireUuidParam } from '../../../../utils/require-uuid-param'
import { EffectiveRangeSchema, TopUpBudgetUsdSchema } from '../../../../utils/allocation-validation'
import { appendProjectTopup } from '../../../../allocations/append-topup'
import { lockProjectRowAt } from '../../../../projects/last-manager'
import { recordOverride } from '../../../../db/audit-override'
import { topupWarnUsd } from '../../../../db/topup-warning'
import { requireWarningAck } from '../../../../utils/warning-ack'
import { AcknowledgedWarning, formatUsd, topupWarning } from '../../../../../shared/override-warnings'
import { clientAddress } from '../../../../utils/client-address'

const PostBody = z.object({
  budget_usd: TopUpBudgetUsdSchema,
  effective: EffectiveRangeSchema,
  reason: z.string().min(1).max(500).optional(),
  acknowledged_warning: AcknowledgedWarning,
})

interface BaseRow {
  scope_type: string
  scope_id: string
  teammate_id: string | null
}

export default defineEventHandler(async (event) => {
  const at = requestClock(event).now
  assertSameOrigin(event)
  const session = await requireAuth(event)
  const hasOrgRole =
    isPlatformAdmin(session.role) ||
    session.role === 'manager' ||
    session.role === 'admin'

  const id = requireUuidParam(event, 'id', 'allocation id')

  if (!hasOrgRole) {
    const [pm] = await withRequestRls(event, (tx) =>
      tx.execute<{ ok: boolean }>(sql`
        SELECT EXISTS (
          SELECT 1 FROM project_assignment pa
          WHERE pa.teammate_id = ${session.teammateId}::uuid
            AND pa.role = 'manager'
            AND pa.effective @> ${at}::timestamptz
        ) AS ok
      `),
    )
    if (!pm?.ok) {
      throw createError({
        statusCode: 403,
        statusMessage: 'Top-ups require a manager or admin role, or being a project manager',
      })
    }
  }

  const body = await readValidatedBody(event, (data) => PostBody.parse(data))
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const [scope] = await tx.execute<{ project_id: string }>(sql`
      SELECT scope_id::text AS project_id FROM allocation
      WHERE id = ${id}::uuid AND scope_type = 'project'
    `)
    const pmAt = scope ? await lockProjectRowAt(tx, scope.project_id, at) : at

    const pmArm = () =>
      tx.execute<BaseRow & Record<string, unknown>>(sql`
        SELECT a.scope_type, a.scope_id::text AS scope_id, a.teammate_id::text AS teammate_id
        FROM allocation a
        WHERE a.id = ${id}::uuid
          AND a.scope_type = 'project'
          AND a.teammate_id IS NULL
          AND EXISTS (
            SELECT 1 FROM project_assignment pa
            WHERE pa.project_id = a.scope_id
              AND pa.teammate_id = ${session.teammateId}::uuid
              AND pa.role = 'manager'
              AND pa.effective @> ${pmAt}::timestamptz
          )
        LIMIT 1
      `)

    let base: (BaseRow & Record<string, unknown>) | undefined
    let via: 'role' | 'project-manager' = 'project-manager'
    if (hasOrgRole) {
      const scoped = await tx.execute<BaseRow & Record<string, unknown>>(sql`
        SELECT scope_type, scope_id::text AS scope_id, teammate_id::text AS teammate_id
        FROM allocation
        WHERE id = ${id}::uuid
          AND ${allocationScopePredicate('allocation')}
        LIMIT 1
      `)
      base = [...scoped][0]
      if (base) via = 'role'
      else base = [...(await pmArm())][0]
    } else {
      base = [...(await pmArm())][0]
    }
    if (!base) {
      // why(security): out-of-scope and missing ids both answer 404 so the id space is not an existence oracle.
      throw createError({ statusCode: 404, statusMessage: 'Focused allocation not found' })
    }
    if (base.scope_type !== 'project') {
      throw createError({
        statusCode: 400,
        statusMessage: 'Top-ups are only supported for project-scope allocations',
      })
    }
    if (base.teammate_id !== null) {
      throw createError({
        statusCode: 400,
        statusMessage: 'Top-ups apply to the project pool — focus the baseline, not a per-developer cap',
      })
    }

    // why(invariant): above the admin's threshold the person is warned and the choice is recorded; the code maximum on the amount stays enforced.
    const warning = topupWarning(Number(body.budget_usd), await topupWarnUsd(tx))
    requireWarningAck(warning, body.acknowledged_warning)

    const topup = await appendProjectTopup(tx, {
      projectId: base.scope_id,
      focusedAllocationId: id,
      budgetUsd: body.budget_usd,
      effective: body.effective,
      actorTeammateId: session.teammateId,
      at,
      reason: body.reason ?? null,
      context: { via },
      ipAddress: ip,
      userAgent: ua,
    })

    if (warning) {
      await recordOverride(tx, {
        actorTeammateId: session.teammateId,
        actorName: session.displayName || session.email,
        area: 'topup',
        choice: `a top-up of ${formatUsd(Number(body.budget_usd))}`,
        warning,
        subjectKind: 'allocation',
        subjectId: id,
        ipAddress: ip,
        userAgent: ua,
      })
    }

    return {
      id: topup.id,
      audit_event_id: topup.auditEventId,
      appended_at: new Date().toISOString(),
      warning,
    }
  })
})
