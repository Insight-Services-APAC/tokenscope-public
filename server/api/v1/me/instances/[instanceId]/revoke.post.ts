import { createError, defineEventHandler } from 'h3'
import { eq } from 'drizzle-orm'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { requireAuth } from '../../../../../auth/rbac'
import { schema } from '../../../../../db'
import { withRequestRls } from '../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../db/audit'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'

export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const session = await requireAuth(event)
  const sid = requireUuidParam(event, 'instanceId', 'instance id')

  await withRequestRls(event, async (tx) => {
    const [row] = await tx
      .select({
        instanceId: schema.instanceAttestation.instanceId,
        teammateId: schema.instanceAttestation.teammateId,
        tsActualEnd: schema.instanceAttestation.tsActualEnd,
      })
      .from(schema.instanceAttestation)
      .where(eq(schema.instanceAttestation.instanceId, sid))
      .limit(1)

    if (!row || row.teammateId !== session.teammateId) {
      // why(security): missing and foreign ids both answer 404, so a peer instance cannot be confirmed to exist.
      throw createError({ statusCode: 404, statusMessage: 'Instance not found' })
    }

    if (row.tsActualEnd) {
      throw createError({ statusCode: 409, statusMessage: 'Instance already revoked' })
    }

    await tx
      .update(schema.instanceAttestation)
      .set({ tsActualEnd: new Date() })
      .where(eq(schema.instanceAttestation.instanceId, sid))

    await recordAuditEvent(tx, {
      eventType: 'instance-revoked',
      actorTeammateId: session.teammateId,
      actorSystem: 'me',
      subjectKind: 'instance',
      subjectId: sid,
      payload: { byUser: true, actorEmail: session.email },
    })
  })

  return { id: sid, revoked: true }
})
