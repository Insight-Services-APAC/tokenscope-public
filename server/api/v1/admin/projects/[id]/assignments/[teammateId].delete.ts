import { defineEventHandler, createError, setResponseStatus, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { requireAuth } from '../../../../../../auth/rbac'
import {
  assertProjectScopeOrManager,
  isProjectAdmin,
  loadProjectTarget,
} from '../../../../../../auth/project-authority'
import { assertSameOrigin } from '../../../../../../auth/csrf'
import { withRequestRls } from '../../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../../db/audit'
import { requireUuidParam } from '../../../../../../utils/require-uuid-param'
import { assertDaysNotArchived, lockArchiveFloor } from '../../../../../../usage/archive-guard'
import { requestClock } from '../../../../../../utils/request-clock'
import {
  countOpenEndedManagers,
  lastManagerConflict,
  lockProjectRowAt,
} from '../../../../../../projects/last-manager'
import { clientAddress } from '../../../../../../utils/client-address'

export default defineEventHandler(async (event) => {
  const caller = await requireAuth(event)
  assertSameOrigin(event)
  const at = requestClock(event).now
  const id = requireUuidParam(event, 'id', 'project id')
  const teammateId = requireUuidParam(event, 'teammateId', 'teammate id')
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    await lockArchiveFloor(tx)
    const proj = await loadProjectTarget(tx, id)
    if (!proj) {
      throw createError({ statusCode: 404, statusMessage: 'Project not found' })
    }
    const lockedAt = await lockProjectRowAt(tx, id, at)
    const via = await assertProjectScopeOrManager(event, tx, proj, lockedAt)
    await assertDaysNotArchived(tx, [new Date().toISOString().slice(0, 10)])
    const managersBefore = await countOpenEndedManagers(tx, id, lockedAt)

    const ended = await tx.execute<{ id: string }>(sql`
      UPDATE project_assignment
      SET effective = tstzrange(lower(effective), NOW())
      WHERE project_id = ${id}::uuid AND teammate_id = ${teammateId}::uuid AND upper_inf(effective)
      RETURNING id::text AS id
    `)
    if (![...ended][0]) {
      throw createError({ statusCode: 404, statusMessage: 'Active assignment not found' })
    }
    if (
      managersBefore > 0 &&
      (await countOpenEndedManagers(tx, id, lockedAt)) === 0 &&
      !isProjectAdmin(caller, proj.regionId)
    ) {
      throw lastManagerConflict()
    }

    await tx.execute(sql`
      DELETE FROM allocation
      WHERE scope_type = 'project' AND scope_id = ${id}::uuid AND teammate_id = ${teammateId}::uuid
    `)

    await recordAuditEvent(tx, {
      eventType: 'project-member-removed',
      actorTeammateId: caller.teammateId,
      subjectKind: 'project',
      subjectId: id,
      payload: { teammate_id: teammateId, via },
      ipAddress: ip,
      userAgent: ua,
    })

    setResponseStatus(event, 204)
    return null
  })
})
