import { createError, defineEventHandler, readValidatedBody } from 'h3'
import { and, eq, isNull } from 'drizzle-orm'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { requireAuth } from '../../../../../auth/rbac'
import { schema } from '../../../../../db'
import { withRequestRls } from '../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../db/audit'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import { DeviceRenameBody } from '../../../../../../shared/schemas/device-name'

export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const session = await requireAuth(event)
  const sid = requireUuidParam(event, 'instanceId', 'instance id')
  const parsed = await readValidatedBody(event, (b) => DeviceRenameBody.safeParse(b))
  if (!parsed.success) {
    throw createError({
      statusCode: 400,
      statusMessage: parsed.error.issues[0]?.message ?? 'Invalid device name',
    })
  }
  const name = parsed.data.name

  await withRequestRls(event, async (tx) => {
    const updated = await tx
      .update(schema.instanceAttestation)
      .set({ displayName: name })
      .where(
        and(
          eq(schema.instanceAttestation.instanceId, sid),
          eq(schema.instanceAttestation.teammateId, session.teammateId),
          isNull(schema.instanceAttestation.tsPurged),
        ),
      )
      .returning({ instanceId: schema.instanceAttestation.instanceId })

    if (!updated.length) {
      const [row] = await tx
        .select({ teammateId: schema.instanceAttestation.teammateId })
        .from(schema.instanceAttestation)
        .where(eq(schema.instanceAttestation.instanceId, sid))
        .limit(1)
      if (!row || row.teammateId !== session.teammateId) {
        // why(security): missing and foreign ids both answer 404, so a peer instance cannot be confirmed to exist.
        throw createError({ statusCode: 404, statusMessage: 'Instance not found' })
      }
      throw createError({ statusCode: 409, statusMessage: 'This device is past its retention period and cannot be named' })
    }

    await recordAuditEvent(tx, {
      eventType: 'instance-renamed',
      actorTeammateId: session.teammateId,
      actorSystem: 'me',
      subjectKind: 'instance',
      subjectId: sid,
      payload: { byUser: true, cleared: name === null },
    })
  })

  return { id: sid, display_name: name }
})
