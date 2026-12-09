import { defineEventHandler, createError, readValidatedBody, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireAuth } from '../../../../auth/rbac'
import { assertProjectScopeOrManager } from '../../../../auth/project-authority'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { requireUuidParam } from '../../../../utils/require-uuid-param'
import { lockProjectRowAt } from '../../../../projects/last-manager'
import { requestClock } from '../../../../utils/request-clock'
import { recordOverride } from '../../../../db/audit-override'
import { projectPoolCents } from '../../../../allocations/pool-total'
import { requireWarningAck } from '../../../../utils/warning-ack'
import { AcknowledgedWarning, capsOverPoolWarning, formatUsd } from '../../../../../shared/override-warnings'
import { clientAddress } from '../../../../utils/client-address'

const Body = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('shared_pool') }),
  z.object({
    mode: z.literal('per_dev_fixed'),
    acknowledged_warning: AcknowledgedWarning,
    caps: z
      .array(
        z.object({
          teammate_id: z.string().uuid(),
          budget_usd: z.string().regex(/^\d+(\.\d{1,2})?$/),
        }),
      )
      .min(1),
  }),
])

const cents = (s: string) => Math.round(Number(s) * 100)

export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const session = await requireAuth(event)
  const id = requireUuidParam(event, 'id', 'allocation id')
  const body = await readValidatedBody(event, (d) => Body.parse(d))
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const [scope] = await tx.execute<{ project_id: string }>(sql`
      SELECT scope_id::text AS project_id FROM allocation
      WHERE id = ${id}::uuid AND scope_type = 'project'
    `)
    const pmAt = scope ? await lockProjectRowAt(tx, scope.project_id, requestClock(event).now) : undefined

    const poolRows = await tx.execute<{
      project_id: string
      budget_usd: string
      effective: string
      region_id: string
      cou_path: string
      allocation_mode: string
    }>(sql`
      SELECT a.scope_id::text AS project_id,
             a.budget_usd::text AS budget_usd,
             a.effective::text AS effective,
             p.region_id::text AS region_id,
             cou.path::text AS cou_path,
             p.allocation_mode::text AS allocation_mode
      FROM allocation a
      JOIN project p ON p.id = a.scope_id AND a.scope_type = 'project'
      JOIN org_unit cou ON cou.id = p.cost_owning_unit_id
      WHERE a.id = ${id}::uuid AND a.teammate_id IS NULL AND a.allocation_kind = 'baseline'
      LIMIT 1
    `)
    const pool = [...poolRows][0]
    if (!pool) {
      throw createError({ statusCode: 404, statusMessage: 'Pool allocation not found' })
    }
    const via = await assertProjectScopeOrManager(event, tx, {
      id: pool.project_id,
      regionId: pool.region_id,
      couPath: pool.cou_path,
    }, pmAt)

    const priorCaps = [
      ...(await tx.execute<{ teammate_id: string; budget_usd: string }>(sql`
        SELECT teammate_id::text AS teammate_id, budget_usd::text AS budget_usd
        FROM allocation
        WHERE scope_type = 'project' AND scope_id = ${pool.project_id}::uuid
          AND teammate_id IS NOT NULL AND effective = ${pool.effective}::tstzrange
        ORDER BY teammate_id
      `)),
    ]
    const before = { mode: pool.allocation_mode, caps: priorCaps }
    const context = { pool_budget_usd: pool.budget_usd, effective: pool.effective, via }

    if (body.mode === 'shared_pool') {
      await recordAuditEvent(tx, {
        eventType: 'allocation-split-set',
        actorTeammateId: session.teammateId,
        subjectKind: 'project',
        subjectId: pool.project_id,
        payload: { before, after: { mode: 'shared_pool', caps: [] }, context },
        ipAddress: ip,
        userAgent: ua,
      })
      await tx.execute(sql`
        DELETE FROM allocation
        WHERE scope_type = 'project' AND scope_id = ${pool.project_id}::uuid
          AND teammate_id IS NOT NULL AND effective = ${pool.effective}::tstzrange
      `)
      await tx.execute(sql`
        UPDATE project SET allocation_mode = 'shared_pool' WHERE id = ${pool.project_id}::uuid
      `)
      return { project_id: pool.project_id, mode: 'shared_pool', caps: [] }
    }

    const assignRows = await tx.execute<{ teammate_id: string }>(sql`
      SELECT teammate_id::text AS teammate_id FROM project_assignment
      WHERE project_id = ${pool.project_id}::uuid AND upper_inf(effective)
    `)
    const assigned = new Set([...assignRows].map((r) => r.teammate_id))
    for (const cap of body.caps) {
      if (!assigned.has(cap.teammate_id)) {
        throw createError({
          statusCode: 422,
          statusMessage: 'Cap target is not assigned to this project',
          data: {
            type: 'https://tokenscope.example.com/errors/cap-unassigned',
            title: 'Assign the teammate first',
            status: 422,
            detail: `Teammate ${cap.teammate_id} must be assigned before receiving a per-dev cap.`,
          },
        })
      }
    }
    const poolTotal = await projectPoolCents(tx, pool.project_id, pool.effective, pool.budget_usd)
    const sum = body.caps.reduce((acc, c) => acc + cents(c.budget_usd), 0)
    // why(invariant): a person's own choice is warned about and recorded, not refused; budgets report and block nothing, so this is a heads-up about the figures.
    const warning = capsOverPoolWarning(sum / 100, poolTotal / 100)
    requireWarningAck(warning, body.acknowledged_warning)

    const evt = await recordAuditEvent(tx, {
      eventType: 'allocation-split-set',
      actorTeammateId: session.teammateId,
      subjectKind: 'project',
      subjectId: pool.project_id,
      payload: { before, after: { mode: 'per_dev_fixed', caps: body.caps }, context },
      ipAddress: ip,
      userAgent: ua,
    })

    if (warning) {
      await recordOverride(tx, {
        actorTeammateId: session.teammateId,
        actorName: session.displayName || session.email,
        area: 'split-caps',
        choice: `per-developer caps of ${formatUsd(sum / 100)} on a project budget of ${formatUsd(poolTotal / 100)}`,
        warning,
        subjectKind: 'project',
        subjectId: pool.project_id,
        ipAddress: ip,
        userAgent: ua,
      })
    }

    await tx.execute(sql`
      DELETE FROM allocation
      WHERE scope_type = 'project' AND scope_id = ${pool.project_id}::uuid
        AND teammate_id IS NOT NULL AND effective = ${pool.effective}::tstzrange
    `)
    for (const cap of body.caps) {
      await tx.execute(sql`
        INSERT INTO allocation
          (scope_type, scope_id, teammate_id, budget_usd, effective, allocation_kind, created_by, audit_event_id, created_event_id, source)
        VALUES
          ('project', ${pool.project_id}::uuid, ${cap.teammate_id}::uuid, ${cap.budget_usd}::numeric,
           ${pool.effective}::tstzrange, 'baseline', ${session.teammateId}::uuid, ${evt.id}::uuid, ${evt.id}::uuid, 'manual')
      `)
    }
    await tx.execute(sql`
      UPDATE project SET allocation_mode = 'per_dev_fixed' WHERE id = ${pool.project_id}::uuid
    `)

    return {
      project_id: pool.project_id,
      mode: 'per_dev_fixed',
      caps: body.caps,
      pool_budget_usd: pool.budget_usd,
      warning,
    }
  })
})
