import { defineEventHandler, getHeader, createError } from 'h3'
import { sql } from 'drizzle-orm'
import { readValidated } from '../../../utils/validated-body'
import { requireRole } from '../../../auth/rbac'
import { assertSameOrigin } from '../../../auth/csrf'
import { requireM365Preview } from '../../../m365/gate'
import { withRequestRls } from '../../../db/request-rls'
import { resetReportCache } from '../../../reporting/report-cache'
import { recordAuditEvent } from '../../../db/audit'
import { connectedTenant, signInTenantId } from '../../../m365/tenant'
import { M365ConnectBody } from '../../../../shared/schemas/m365'
import { clientAddress } from '../../../utils/client-address'

export default defineEventHandler(async (event) => {
  await requireM365Preview(event)
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const body = await readValidated(event, M365ConnectBody)
  const expected = signInTenantId()
  if (expected !== null && expected !== body.tenantId) {
    throw createError({
      statusCode: 400,
      statusMessage: 'Bad Request',
      data: { detail: 'Connect the tenant people sign in to TokenScope from: its reports are read with the same app registration.' },
    })
  }
  const result = await withRequestRls(event, async (tx) => {
    await tx.execute(sql`LOCK TABLE m365_tenant IN SHARE ROW EXCLUSIVE MODE`)
    const [other] = [
      ...(await tx.execute<{ tenant_id: string; disconnected_at: string | null }>(sql`
        SELECT tenant_id, disconnected_at::text AS disconnected_at FROM m365_tenant WHERE tenant_id <> ${body.tenantId} LIMIT 1`)),
    ]
    if (other) {
      throw createError({
        statusCode: 409,
        statusMessage: 'Conflict',
        data: {
          detail: other.disconnected_at === null
            ? 'Another tenant is connected. TokenScope reads one Microsoft 365 tenant, the one people sign in from.'
            : `TokenScope keeps the Microsoft 365 figures of tenant ${other.tenant_id}. Reconnect that tenant: a different one would mix two tenants' figures.`,
        },
      })
    }
    await tx.execute(sql`
      INSERT INTO m365_tenant (tenant_id, display_name, connected_by, connected_at, disconnected_at)
      VALUES (${body.tenantId}, ${body.displayName ?? null}, ${caller.teammateId}::uuid, now(), NULL)
      ON CONFLICT (tenant_id) DO UPDATE SET
        display_name = coalesce(EXCLUDED.display_name, m365_tenant.display_name),
        connected_by = CASE WHEN m365_tenant.disconnected_at IS NULL THEN m365_tenant.connected_by ELSE EXCLUDED.connected_by END,
        connected_at = CASE WHEN m365_tenant.disconnected_at IS NULL THEN m365_tenant.connected_at ELSE now() END,
        disconnected_at = NULL`)
    await recordAuditEvent(tx, {
      eventType: 'm365-tenant-connected',
      actorTeammateId: caller.teammateId,
      subjectKind: 'platform',
      payload: { tenantId: body.tenantId },
      ipAddress: clientAddress(event) ?? null,
      userAgent: getHeader(event, 'user-agent') ?? null,
    })
    return { tenant: await connectedTenant(tx) }
  })
  resetReportCache()
  return result
})
