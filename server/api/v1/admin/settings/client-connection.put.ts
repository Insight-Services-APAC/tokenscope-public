import { defineEventHandler, getHeader } from 'h3'
import { readValidated } from '../../../../utils/validated-body'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import {
  getClientConnectionPolicy,
  lockClientConnectionPolicy,
  upsertClientConnectionPolicy,
  toWire,
} from '../../../../db/client-connection'
import { ClientConnectionBody, type ClientConnectionPolicy } from '../../../../../shared/connect'
import { clientAddress } from '../../../../utils/client-address'

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const body = await readValidated(event, ClientConnectionBody)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  const next: ClientConnectionPolicy = {
    marketplaceSource: body.marketplace_source,
    marketplaceRef: body.marketplace_ref,
    marketplaceName: body.marketplace_name,
    claudePlugin: body.claude_plugin,
    copilotPlugin: body.copilot_plugin,
    enabledClients: body.enabled_clients,
    supportUrl: body.support_url,
  }

  return await withRequestRls(event, async (tx) => {
    await lockClientConnectionPolicy(tx)
    const before = await getClientConnectionPolicy(tx)
    const row = await upsertClientConnectionPolicy(tx, next, caller.teammateId)
    await recordAuditEvent(tx, {
      eventType: 'client-connection-policy-updated',
      actorTeammateId: caller.teammateId,
      subjectKind: 'platform',
      payload: { before: toWire(before), after: toWire(row) },
      ipAddress: ip,
      userAgent: ua,
    })
    return { configured: true, ...toWire(row), updated_by: row.updatedBy, updated_at: row.updatedAt }
  })
})
