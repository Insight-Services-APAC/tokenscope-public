import { defineEventHandler, createError, getHeader } from 'h3'
import { readValidated } from '../../../../utils/validated-body'
import { z } from 'zod'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { requireActivityScope } from '../../../../auth/activity-scope'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { pgErrorCode } from '../../../../db/pg-error'
import { displayText, ACTIVITY_LABEL_MAX } from '#shared/schemas/display-text'
import { activityType } from '../../../../../drizzle/schema'
import { clientAddress } from '../../../../utils/client-address'
import { AgentPartBody } from '#shared/schemas/agent-cost'

const Body = z.object({
  region_id: z.string().uuid().nullable(),
  label: displayText(ACTIVITY_LABEL_MAX, { trim: true }),
  sort_order: z.coerce.number().int().min(0).max(100000).optional(),
  part: AgentPartBody.optional(),
})

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)
  const body = await readValidated(event, Body)

  await requireActivityScope(event, caller, body.region_id)

  const isGlobal = body.region_id === null
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    let created: { id: string; label: string }
    try {
      const [row] = await tx
        .insert(activityType)
        .values({
          regionId: body.region_id,
          label: body.label,
          isStandard: isGlobal,
          ...(body.sort_order !== undefined ? { sortOrder: body.sort_order } : {}),
          ...(body.part ? { part: body.part } : {}),
        })
        .returning({ id: activityType.id, label: activityType.label })
      created = row!
    } catch (err: unknown) {
      if (pgErrorCode(err) === '23505') {
        throw createError({
          statusCode: 409,
          statusMessage: 'Activity tag already exists',
          data: {
            type: 'https://tokenscope.example.com/errors/conflict',
            title: 'Activity tag already exists',
            status: 409,
            detail: `An activity tag '${body.label}' already exists in this ${isGlobal ? 'global' : 'region'} scope (case-insensitive).`,
          },
        })
      }
      throw err
    }

    await recordAuditEvent(tx, {
      eventType: 'activity-type-created',
      actorTeammateId: caller.teammateId,
      subjectKind: 'activity-type',
      subjectId: created.id,
      payload: {
        region_id: body.region_id,
        label: body.label,
        is_standard: isGlobal,
        scope: isGlobal ? 'global' : 'region',
        ...(body.sort_order !== undefined ? { sort_order: body.sort_order } : {}),
        ...(body.part ? { part: body.part } : {}),
      },
      ipAddress: ip,
      userAgent: ua,
    })

    return {
      id: created.id,
      region_id: body.region_id,
      label: created.label,
      is_standard: isGlobal,
      part: body.part ?? null,
      scope: isGlobal ? 'global' : ('region' as 'global' | 'region'),
    }
  })
})
