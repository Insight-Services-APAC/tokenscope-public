import { createError, defineEventHandler } from 'h3'
import { readValidated } from '../../../../utils/validated-body'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole, requireRegionScope } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { evaluateRoleChange, canAssignRole, canModifyHolderOf } from '../../../../auth/admin-guards'
import { recordAuditEvent } from '../../../../db/audit'
import { isUntiedOid, tieRowToAccount } from '../../../../auth/ensure-real-identity'
import { requireUuidParam } from '../../../../utils/require-uuid-param'
import { ROLES, isRole, isUngrantableRole, roleLabel, type Role } from '../../../../../shared/auth/roles'
import { revokeInteractiveCredentialsOf } from '../../../../auth/emit-revocation'
import { refuseDemoReaderChange } from '../../../../auth/shared-demo'

const Body = z.object({
  role: z.enum(ROLES),
})

interface TargetRow extends Record<string, unknown> {
  entra_oid: string
  id: string
  region_id: string
  email: string
  role: string
}

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  // why(security): the CSRF check runs before any DB read so a cross-origin request never touches the teammate row.
  assertSameOrigin(event)

  const teammateId = requireUuidParam(event, 'id', 'teammate id')

  const body = await readValidated(event, Body)
  if (!isRole(body.role)) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid role' })
  }
  const newRole: Role = body.role

  const result = await withRequestRls(event, async (tx) => {
    const targetRows = await tx.execute<TargetRow>(sql`
      SELECT id::text AS id, region_id::text AS region_id, email, role, entra_oid
      FROM teammate WHERE id = ${teammateId}::uuid LIMIT 1
    `)
    const target = [...targetRows][0]
    if (!target) {
      throw createError({
        statusCode: 404,
        statusMessage: 'Teammate not found',
        data: {
          type: 'https://tokenscope.example.com/errors/not-found',
          title: 'Teammate not found',
          status: 404,
          detail: 'No teammate matches the supplied id (or RLS denied access).',
        },
      })
    }
    await requireRegionScope(event, target.region_id)
    refuseDemoReaderChange(event.context.sharedDemoReaders, target.email)

    if (!isRole(target.role)) {
      throw createError({
        statusCode: 500,
        statusMessage: `Target teammate has unrecognised role '${target.role}'`,
      })
    }
    // why(rbac): a caller may not assign a role above their own or change the holder of a higher role.
    if (!canAssignRole(caller.role, newRole) || !canModifyHolderOf(caller.role, target.role)) {
      throw createError({
        statusCode: 403,
        statusMessage: 'Role grant not permitted',
        data: {
          type: 'https://tokenscope.example.com/errors/role-grant',
          title: 'Role grant not permitted',
          status: 403,
          detail: isUngrantableRole(newRole)
            ? `${roleLabel(newRole)} can no longer be granted.`
            : `${roleLabel(caller.role)} cannot change ${roleLabel(target.role)} to ${roleLabel(newRole)}: only an Admin may grant org-wide roles or modify a holder of an org-wide or retired role.`,
        },
      })
    }

    const verdict = evaluateRoleChange(
      { role: caller.role, teammateId: caller.teammateId },
      { id: target.id, role: target.role },
      newRole,
    )
    if (!verdict.allowed) {
      const titleByReason: Record<string, string> = {
        'self-role-change-blocked': 'Self role-change blocked',
        'same-role-noop': 'Same role',
      }
      const detailByReason: Record<string, string> = {
        'self-role-change-blocked':
          'You cannot change your own role. Have another Admin do it.',
        'same-role-noop':
          'Target already has the requested role; no change applied.',
      }
      throw createError({
        statusCode: verdict.status,
        statusMessage: titleByReason[verdict.reason] ?? 'Refused',
        data: {
          type: `https://tokenscope.example.com/errors/${verdict.reason}`,
          title: titleByReason[verdict.reason] ?? 'Refused',
          status: verdict.status,
          detail: detailByReason[verdict.reason] ?? 'Role change refused.',
          reason: verdict.reason,
        },
      })
    }

    // why(security): a role given to a bare address would pass to whoever holds that address at the first sign-in, so it is tied to a directory account first; taking a role away needs no account.
    if (newRole !== 'developer' && isUntiedOid(target.entra_oid)) {
      await tieRowToAccount(tx, target.id, caller.teammateId, 'role-grant')
    }

    await recordAuditEvent(tx, {
      eventType: 'teammate-role-changed',
      actorTeammateId: caller.teammateId,
      actorSystem: 'admin-ui',
      subjectKind: 'teammate',
      subjectId: target.id,
      payload: {
        previousRole: target.role,
        newRole,
        targetEmail: target.email,
        regionId: target.region_id,
        sessionsRevoked: true,
      },
    })

    await tx.execute(sql`
      UPDATE teammate
      SET role = ${newRole}, revoked_at = NOW()
      WHERE id = ${target.id}::uuid
    `)
    await revokeInteractiveCredentialsOf(tx as never, target.id)

    return { previousRole: target.role, newRole }
  })

  return { ok: true, ...result }
})
