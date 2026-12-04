import { createError, defineEventHandler, getRouterParam, setResponseStatus } from 'h3'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { assertSameOrigin } from '../../../auth/csrf'
import { requireRole, requireRegionScope } from '../../../auth/rbac'
import { canModifyHolderOf } from '../../../auth/admin-guards'
import type { Role } from '../../../../shared/auth/roles'
import { schema } from '../../../db'
import { withRequestRls } from '../../../db/request-rls'
import { recordAuditEvent } from '../../../db/audit'

const SidSchema = z.string().uuid()

export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const session = await requireRole(event, 'admin')
  const parsed = SidSchema.safeParse(getRouterParam(event, 'instanceId'))
  if (!parsed.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid instance id' })
  }
  const sid = parsed.data

  await withRequestRls(event, async (tx) => {
    const [row] = await tx
      .select({
        instanceId: schema.instanceAttestation.instanceId,
        tsActualEnd: schema.instanceAttestation.tsActualEnd,
        regionId: schema.teammate.regionId,
        teammateRole: schema.teammate.role,
      })
      .from(schema.instanceAttestation)
      .innerJoin(schema.teammate, eq(schema.teammate.id, schema.instanceAttestation.teammateId))
      .where(eq(schema.instanceAttestation.instanceId, sid))
      .limit(1)
    if (!row) throw createError({ statusCode: 404, statusMessage: 'Instance not found' })

    await requireRegionScope(event, row.regionId)
    if (!canModifyHolderOf(session.role, row.teammateRole as Role)) {
      throw createError({ statusCode: 403, statusMessage: 'Only an Admin may act on this teammate' })
    }

    if (!row.tsActualEnd) {
      await tx
        .update(schema.instanceAttestation)
        .set({ tsActualEnd: new Date() })
        .where(eq(schema.instanceAttestation.instanceId, sid))
    }

    await recordAuditEvent(tx, {
      eventType: 'session-admin-deleted',
      actorTeammateId: session.teammateId,
      actorSystem: 'admin',
      subjectKind: 'session',
      subjectId: sid,
      payload: { adminEmail: session.email },
    })
  })

  setResponseStatus(event, 204)
  return null
})
