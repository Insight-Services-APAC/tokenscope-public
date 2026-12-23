import { defineEventHandler, createError, getHeader } from 'h3'
import { readValidated } from '../../../../../../utils/validated-body'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireAuth } from '../../../../../../auth/rbac'
import {
  assertProjectScopeOrManager,
  isProjectAdmin,
  loadProjectTarget,
  pmCannotPromote,
} from '../../../../../../auth/project-authority'
import { isUntiedOid, tieRowToAccount } from '../../../../../../auth/ensure-real-identity'
import { assertSameOrigin } from '../../../../../../auth/csrf'
import { withRequestRls } from '../../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../../db/audit'
import { requireUuidParam } from '../../../../../../utils/require-uuid-param'
import { requestClock } from '../../../../../../utils/request-clock'
import {
  countOpenEndedManagers,
  lastManagerConflict,
  lockProjectRowAt,
} from '../../../../../../projects/last-manager'
import { clientAddress } from '../../../../../../utils/client-address'

const Body = z.object({
  role: z.enum(['manager', 'member']),
})

export default defineEventHandler(async (event) => {
  const caller = await requireAuth(event)
  assertSameOrigin(event)
  const at = requestClock(event).now
  const id = requireUuidParam(event, 'id', 'project id')
  const teammateId = requireUuidParam(event, 'teammateId', 'teammate id')
  const body = await readValidated(event, Body)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const proj = await loadProjectTarget(tx, id)
    if (!proj) {
      throw createError({ statusCode: 404, statusMessage: 'Project not found' })
    }
    const lockedAt = await lockProjectRowAt(tx, id, at)
    const via = await assertProjectScopeOrManager(event, tx, proj, lockedAt)

    const updated = await tx.execute<{ id: string; prior_role: string }>(sql`
      UPDATE project_assignment pa
      SET role = ${body.role}
      FROM (
        SELECT id, role AS prior_role FROM project_assignment
        WHERE project_id = ${id}::uuid
          AND teammate_id = ${teammateId}::uuid
          AND effective @> ${lockedAt}::timestamptz
        LIMIT 1
      ) cur
      WHERE pa.id = cur.id
      RETURNING pa.id::text AS id, cur.prior_role
    `)
    const row = [...updated][0]
    if (!row) {
      throw createError({ statusCode: 404, statusMessage: 'No open assignment for this teammate' })
    }
    if (
      row.prior_role === 'manager' &&
      body.role !== 'manager' &&
      (await countOpenEndedManagers(tx, id, lockedAt)) === 0 &&
      !isProjectAdmin(caller, proj.regionId)
    ) {
      throw lastManagerConflict()
    }

    if (body.role === 'manager' && row.prior_role !== 'manager') {
      // why(security): a project given to a bare address would pass to whoever holds that address at the first sign-in, so it is tied to a directory account first.
      const [tm] = [...(await tx.execute<{ entra_oid: string }>(sql`SELECT entra_oid FROM teammate WHERE id = ${teammateId}::uuid`))]
      if (tm && isUntiedOid(tm.entra_oid)) {
        if (via === 'project-manager') throw pmCannotPromote()
        await tieRowToAccount(tx, teammateId, caller.teammateId, 'project-manager-change')
      }
    }

    if (row.prior_role !== body.role) {
      await recordAuditEvent(tx, {
        eventType: 'project-member-role-changed',
        actorTeammateId: caller.teammateId,
        subjectKind: 'project',
        subjectId: id,
        payload: { teammate_id: teammateId, before: row.prior_role, after: body.role, via },
        ipAddress: ip,
        userAgent: ua,
      })
    }

    return { id: row.id, teammate_id: teammateId, role: body.role }
  })
})
