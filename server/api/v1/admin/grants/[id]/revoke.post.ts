import { createError, defineEventHandler } from 'h3'
import { eq } from 'drizzle-orm'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { requireRole, requireRegionScope } from '../../../../../auth/rbac'
import { canModifyHolderOf } from '../../../../../auth/admin-guards'
import type { Role } from '../../../../../../shared/auth/roles'
import { schema } from '../../../../../db'
import { withRequestRls } from '../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../db/audit'
import { revokeGrant } from '../../../../../utils/grant-revoke'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'

export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const session = await requireRole(event, 'admin')
  const id = requireUuidParam(event, 'id', 'grant id')

  const result = await withRequestRls(event, async (tx) => {
    const [row] = await tx
      .select({
        id: schema.oauthToken.id,
        teammateId: schema.oauthToken.teammateId,
        scope: schema.oauthToken.scope,
        revokedAt: schema.oauthToken.revokedAt,
        instanceId: schema.oauthToken.instanceId,
        regionId: schema.teammate.regionId,
        teammateEmail: schema.teammate.email,
        teammateRole: schema.teammate.role,
      })
      .from(schema.oauthToken)
      .innerJoin(schema.teammate, eq(schema.teammate.id, schema.oauthToken.teammateId))
      .where(eq(schema.oauthToken.id, id))
      .limit(1)

    if (!row) {
      throw createError({ statusCode: 404, statusMessage: 'Grant not found' })
    }

    // why(rbac): region gate runs before any mutation, inside the RLS transaction, so a denial rolls back.
    await requireRegionScope(event, row.regionId)
    if (!canModifyHolderOf(session.role, row.teammateRole as Role)) {
      throw createError({ statusCode: 403, statusMessage: 'Only an Admin may act on this teammate' })
    }

    const revoked = await revokeGrant(tx, row)

    await recordAuditEvent(tx, {
      eventType: 'grant-revoked',
      actorTeammateId: session.teammateId,
      actorSystem: 'admin',
      subjectKind: 'grant',
      subjectId: id,
      payload: {
        adminEmail: session.email,
        grantTeammateId: row.teammateId,
        grantTeammateEmail: row.teammateEmail,
        isEmit: revoked.isEmit,
        instancesEnded: revoked.instancesEnded,
        alreadyRevoked: !revoked.revoked,
      },
    })

    return revoked
  })

  return { id, revoked: result.revoked, is_emit: result.isEmit, instances_ended: result.instancesEnded }
})
