import { createError, defineEventHandler } from 'h3'
import { eq } from 'drizzle-orm'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { requireAuth } from '../../../../../auth/rbac'
import { schema } from '../../../../../db'
import { withRequestRls } from '../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../db/audit'
import { revokeGrant } from '../../../../../utils/grant-revoke'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'

export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const session = await requireAuth(event)
  const id = requireUuidParam(event, 'id', 'grant id')

  const result = await withRequestRls(event, async (tx) => {
    const [row] = await tx
      .select({
        id: schema.oauthToken.id,
        teammateId: schema.oauthToken.teammateId,
        scope: schema.oauthToken.scope,
        revokedAt: schema.oauthToken.revokedAt,
        instanceId: schema.oauthToken.instanceId,
      })
      .from(schema.oauthToken)
      .where(eq(schema.oauthToken.id, id))
      .limit(1)

    if (!row || row.teammateId !== session.teammateId) {
      throw createError({ statusCode: 404, statusMessage: 'Grant not found' })
    }

    const revoked = await revokeGrant(tx, row)

    await recordAuditEvent(tx, {
      eventType: 'grant-revoked',
      actorTeammateId: session.teammateId,
      actorSystem: 'me',
      subjectKind: 'grant',
      subjectId: id,
      payload: {
        byUser: true,
        actorEmail: session.email,
        isEmit: revoked.isEmit,
        instancesEnded: revoked.instancesEnded,
        alreadyRevoked: !revoked.revoked,
      },
    })

    return revoked
  })

  return { id, revoked: result.revoked, is_emit: result.isEmit, instances_ended: result.instancesEnded }
})
