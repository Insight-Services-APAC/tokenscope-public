import { defineEventHandler, getHeader, createError } from 'h3'
import { sql } from 'drizzle-orm'
import { readValidated } from '../../../../utils/validated-body'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { requireM365Preview } from '../../../../m365/gate'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { requestClock } from '../../../../utils/request-clock'
import { addDays, M365_BACKFILL_MAX_DAYS } from '../../../../m365/days'
import { connectedTenant } from '../../../../m365/tenant'
import { M365BackfillBody } from '../../../../../shared/schemas/m365'
import { clientAddress } from '../../../../utils/client-address'

export default defineEventHandler(async (event) => {
  await requireM365Preview(event)
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const body = await readValidated(event, M365BackfillBody)
  const today = requestClock(event).today
  if (body.to >= today || body.from < addDays(today, -M365_BACKFILL_MAX_DAYS)) {
    throw createError({
      statusCode: 400,
      statusMessage: 'Bad Request',
      data: { detail: 'Choose completed days: up to yesterday, and no more than 13 months back.' },
    })
  }
  return await withRequestRls(event, async (tx) => {
    const tenant = await connectedTenant(tx)
    if (!tenant) throw createError({ statusCode: 404, statusMessage: 'Not Found', data: { detail: 'No tenant is connected.' } })
    await tx.execute(sql`
      UPDATE m365_tenant SET backfill_from = ${body.from}::date, backfill_to = ${body.to}::date, backfill_requested_at = now()
       WHERE tenant_id = ${tenant.tenantId}`)
    await recordAuditEvent(tx, {
      eventType: 'm365-backfill-requested',
      actorTeammateId: caller.teammateId,
      subjectKind: 'platform',
      payload: { from: body.from, to: body.to },
      ipAddress: clientAddress(event) ?? null,
      userAgent: getHeader(event, 'user-agent') ?? null,
    })
    return { tenant: await connectedTenant(tx) }
  })
})
