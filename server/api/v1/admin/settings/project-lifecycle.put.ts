import { defineEventHandler, getHeader } from 'h3'
import { readValidated } from '../../../../utils/validated-body'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { requireWarningAck } from '../../../../utils/warning-ack'
import { recordOverride } from '../../../../db/audit-override'
import { LifecycleBody, lifecycleWarnings } from '../../../../../shared/override-warnings'
import { upsertLifecyclePolicy } from '../../../../db/project-lifecycle-policy'
import { clientAddress } from '../../../../utils/client-address'

const Body = LifecycleBody

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const body = await readValidated(event, Body)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  // why(invariant): a value beyond the usual range is warned about and recorded, not refused; negatives and a zero warning stay refused by the schema.
  const warning = lifecycleWarnings(body.grace_hours, body.warn_days)
  requireWarningAck(warning, body.acknowledged_warning)

  return await withRequestRls(event, async (tx) => {
    await upsertLifecyclePolicy(tx, {
      scopeType: 'platform',
      scopeId: null,
      graceHours: body.grace_hours,
      warnDays: body.warn_days,
      updatedBy: caller.teammateId,
    })
    await recordAuditEvent(tx, {
      eventType: 'project-lifecycle-policy-updated',
      actorTeammateId: caller.teammateId,
      subjectKind: 'platform',
      payload: { scope: 'platform', grace_hours: body.grace_hours, warn_days: body.warn_days },
      ipAddress: ip,
      userAgent: ua,
    })
    if (warning) {
      await recordOverride(tx, {
        actorTeammateId: caller.teammateId,
        actorName: caller.displayName || caller.email,
        area: 'project-lifecycle',
        choice: `a company grace period of ${body.grace_hours} hours and a warning of ${body.warn_days} days`,
        warning,
        subjectKind: 'platform',
        ipAddress: ip,
        userAgent: ua,
      })
    }
    return { scope: 'platform', grace_hours: body.grace_hours, warn_days: body.warn_days, warning }
  })
})
