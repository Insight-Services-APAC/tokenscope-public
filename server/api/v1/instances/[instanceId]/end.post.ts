import { createError, defineEventHandler, getRouterParam, setResponseStatus } from 'h3'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { getDb, schema } from '../../../../db'
import { withMachineRls } from '../../../../db/machine-rls'
import { requireOAuthBearer } from '../../../../auth/oauth-bearer'
import { recordAuditEvent } from '../../../../db/audit'

const SidSchema = z.string().uuid()

export default defineEventHandler(async (event) => {
  const parsed = SidSchema.safeParse(getRouterParam(event, 'instanceId'))
  if (!parsed.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid instance id' })
  }
  const sid = parsed.data

  // why(security): authenticate before any instance lookup so an unknown id is not told apart from a foreign one.
  const teammate = await requireOAuthBearer(event, 'tokenscope.emit', getDb() as never, sid)

  await withMachineRls(teammate, async (tx) => {
    const [row] = await tx
      .select({
        instanceId: schema.instanceAttestation.instanceId,
        teammateId: schema.instanceAttestation.teammateId,
        tsActualEnd: schema.instanceAttestation.tsActualEnd,
      })
      .from(schema.instanceAttestation)
      .where(eq(schema.instanceAttestation.instanceId, sid))
      .limit(1)

    if (!row || !row.teammateId || row.teammateId !== teammate.teammateId) {
      throw createError({ statusCode: 404, statusMessage: 'Instance not found' })
    }

    if (row.tsActualEnd) return

    await tx
      .update(schema.instanceAttestation)
      .set({ tsActualEnd: new Date() })
      .where(eq(schema.instanceAttestation.instanceId, sid))

    await recordAuditEvent(tx, {
      eventType: 'session-ended',
      actorTeammateId: row.teammateId,
      actorSystem: 'attestation-api',
      subjectKind: 'session',
      subjectId: sid,
      payload: { reason: 'client-end' },
    })
  })

  setResponseStatus(event, 204)
  return null
})
