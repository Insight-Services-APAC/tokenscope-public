import { defineEventHandler, createError, getHeader } from 'h3'
import { readValidated } from '../../../../../utils/validated-body'
import { sql } from 'drizzle-orm'
import { requireRole, requireRegionScope } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../db/audit'
import { requireWarningAck } from '../../../../../utils/warning-ack'
import { recordOverride } from '../../../../../db/audit-override'
import { LifecycleBody, lifecycleWarnings } from '../../../../../../shared/override-warnings'
import { upsertLifecyclePolicy } from '../../../../../db/project-lifecycle-policy'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import { translatePgConstraintError } from '../../../../../utils/pg-constraint-error'
import { clientAddress } from '../../../../../utils/client-address'

const Body = LifecycleBody

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)
  const regionId = requireUuidParam(event, 'id', 'region id')
  const body = await readValidated(event, Body)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  // why(invariant): a value beyond the usual range is warned about and recorded, not refused; negatives and a zero warning stay refused by the schema.
  const warning = lifecycleWarnings(body.grace_hours, body.warn_days)

  return await withRequestRls(event, async (tx) => {
    await requireRegionScope(event, regionId)
    requireWarningAck(warning, body.acknowledged_warning)
    const regionRows = await tx.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM region WHERE id = ${regionId}::uuid LIMIT 1
    `)
    if (![...regionRows][0]) {
      throw createError({
        statusCode: 404,
        statusMessage: 'Region not found',
        data: {
          type: 'https://tokenscope.example.com/errors/not-found',
          title: 'Region not found',
          status: 404,
          detail: 'No region matches the supplied id.',
        },
      })
    }
    try {
      await upsertLifecyclePolicy(tx, {
        scopeType: 'region',
        scopeId: regionId,
        graceHours: body.grace_hours,
        warnDays: body.warn_days,
        updatedBy: caller.teammateId,
      })
    } catch (err: unknown) {
      translatePgConstraintError(err, {
        '23503': {
          status: 404,
          title: 'Region not found',
          detail: 'The region was deleted while saving the lifecycle policy.',
        },
      })
    }
    await recordAuditEvent(tx, {
      eventType: 'project-lifecycle-policy-updated',
      actorTeammateId: caller.teammateId,
      subjectKind: 'region',
      subjectId: regionId,
      payload: { scope: 'region', region_id: regionId, grace_hours: body.grace_hours, warn_days: body.warn_days },
      ipAddress: ip,
      userAgent: ua,
    })
    if (warning) {
      await recordOverride(tx, {
        actorTeammateId: caller.teammateId,
        actorName: caller.displayName || caller.email,
        area: 'project-lifecycle',
        choice: `a region grace period of ${body.grace_hours} hours and a warning of ${body.warn_days} days`,
        warning,
        subjectKind: 'region',
        subjectId: regionId,
        ipAddress: ip,
        userAgent: ua,
      })
    }
    return { scope: 'region', region_id: regionId, grace_hours: body.grace_hours, warn_days: body.warn_days, warning }
  })
})
