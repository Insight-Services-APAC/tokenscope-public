import { defineEventHandler, getHeader, createError } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../auth/rbac'
import { assertSameOrigin } from '../../../auth/csrf'
import { requireM365Preview } from '../../../m365/gate'
import { withRequestRls } from '../../../db/request-rls'
import { resetReportCache } from '../../../reporting/report-cache'
import { recordAuditEvent } from '../../../db/audit'
import { closeM365Conditions } from '../../../m365/off'
import { clientAddress } from '../../../utils/client-address'

export default defineEventHandler(async (event) => {
  await requireM365Preview(event)
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const result = await withRequestRls(event, async (tx) => {
    const rows = [
      ...(await tx.execute<{ tenant_id: string }>(sql`
        UPDATE m365_tenant SET disconnected_at = now(), backfill_from = NULL, backfill_to = NULL
         WHERE disconnected_at IS NULL RETURNING tenant_id`)),
    ]
    if (rows.length === 0) throw createError({ statusCode: 404, statusMessage: 'Not Found', data: { detail: 'No tenant is connected.' } })
    await closeM365Conditions(tx)
    await recordAuditEvent(tx, {
      eventType: 'm365-tenant-disconnected',
      actorTeammateId: caller.teammateId,
      subjectKind: 'platform',
      payload: { tenantId: rows[0]!.tenant_id },
      ipAddress: clientAddress(event) ?? null,
      userAgent: getHeader(event, 'user-agent') ?? null,
    })
    return { tenant: null }
  })
  resetReportCache()
  return result
})
