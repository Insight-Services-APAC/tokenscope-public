import { defineEventHandler, createError, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { requireAuth } from '../../../../auth/rbac'
import { assertProjectManagerOrAdmin, loadProjectTarget } from '../../../../auth/project-authority'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { requireUuidParam } from '../../../../utils/require-uuid-param'
import { readValidated } from '../../../../utils/validated-body'
import { assertEndDateChangeNotArchived, lockArchiveFloor } from '../../../../usage/archive-guard'
import { endDateAssignment } from '../../../../projects/end-date'
import { lockProjectRowAt } from '../../../../projects/last-manager'
import { requestClock } from '../../../../utils/request-clock'
import { ProjectTimelineBody } from '../../../../../shared/schemas/project-budget'
import { clientAddress } from '../../../../utils/client-address'

export default defineEventHandler(async (event) => {
  const caller = await requireAuth(event)
  assertSameOrigin(event)
  const id = requireUuidParam(event, 'id', 'project id')
  const body = await readValidated(event, ProjectTimelineBody)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    await lockArchiveFloor(tx)
    const proj = await loadProjectTarget(tx, id)
    if (!proj) {
      throw createError({ statusCode: 404, statusMessage: 'Project not found' })
    }
    const lockedAt = await lockProjectRowAt(tx, id, requestClock(event).now)
    // why(rbac): the PM check runs at the post-lock instant, so a removal this request waited on is seen.
    const via = await assertProjectManagerOrAdmin(event, tx, proj, lockedAt)

    await assertEndDateChangeNotArchived(tx, id, body.end_date)
    const [before] = await tx.execute<{ end_date: string | null }>(sql`
      SELECT end_date::text AS end_date FROM project WHERE id = ${id}::uuid
    `)
    const [updated] = await tx.execute<{ id: string; code: string; end_date: string | null }>(sql`
      UPDATE project SET ${endDateAssignment(body.end_date)}
      WHERE id = ${id}::uuid
      RETURNING id::text AS id, code, end_date::text AS end_date
    `)

    await recordAuditEvent(tx, {
      eventType: 'project-updated',
      actorTeammateId: caller.teammateId,
      subjectKind: 'project',
      subjectId: id,
      payload: {
        region_id: proj.regionId,
        changed: { end_date: body.end_date },
        before: { end_date: before?.end_date ?? null },
        context: { via, surface: 'project-timeline' },
      },
      ipAddress: ip,
      userAgent: ua,
    })

    return { id: updated!.id, code: updated!.code, end_date: updated!.end_date }
  })
})
