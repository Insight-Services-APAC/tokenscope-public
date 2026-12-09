import { defineEventHandler, createError, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { requireAuth } from '../../../../auth/rbac'
import { assertProjectManagerOrAdmin, loadProjectTarget } from '../../../../auth/project-authority'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { requireUuidParam } from '../../../../utils/require-uuid-param'
import { readValidated } from '../../../../utils/validated-body'
import { lockProjectRowAt } from '../../../../projects/last-manager'
import { requestClock } from '../../../../utils/request-clock'
import { PursuitOutcomeBody } from '../../../../../shared/schemas/pursuit-outcome'
import { clientAddress } from '../../../../utils/client-address'

export default defineEventHandler(async (event) => {
  const caller = await requireAuth(event)
  assertSameOrigin(event)
  const id = requireUuidParam(event, 'id', 'project id')
  const body = await readValidated(event, PursuitOutcomeBody)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const proj = await loadProjectTarget(tx, id)
    if (!proj) {
      throw createError({ statusCode: 404, statusMessage: 'Project not found' })
    }
    const lockedAt = await lockProjectRowAt(tx, id, requestClock(event).now)
    // why(rbac): the manager check runs at the post-lock instant, so a removal this request waited on is seen.
    const via = await assertProjectManagerOrAdmin(event, tx, proj, lockedAt)

    const [before] = await tx.execute<{ type: string; pursuit_outcome: string | null }>(sql`
      SELECT type, pursuit_outcome FROM project WHERE id = ${id}::uuid
    `)
    // why(invariant): an outcome is set only on a pursuit, though one already there survives a type change and may be cleared on any type.
    if (body.pursuit_outcome !== null && before?.type !== 'pursuit') {
      throw createError({ statusCode: 400, statusMessage: 'Bad Request', message: 'Only a pursuit project has an outcome.' })
    }
    const [updated] = await tx.execute<{ id: string; code: string; pursuit_outcome: string | null }>(sql`
      UPDATE project SET pursuit_outcome = ${body.pursuit_outcome}
      WHERE id = ${id}::uuid
      RETURNING id::text AS id, code, pursuit_outcome
    `)

    await recordAuditEvent(tx, {
      eventType: 'project-updated',
      actorTeammateId: caller.teammateId,
      subjectKind: 'project',
      subjectId: id,
      payload: {
        region_id: proj.regionId,
        changed: { pursuit_outcome: body.pursuit_outcome },
        before: { pursuit_outcome: before?.pursuit_outcome ?? null },
        context: { via, surface: 'project-pursuit-outcome' },
      },
      ipAddress: ip,
      userAgent: ua,
    })

    return { id: updated!.id, code: updated!.code, pursuit_outcome: updated!.pursuit_outcome }
  })
})
