import { defineEventHandler, getHeader } from 'h3'
import { requireRole } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../db/audit'
import { runGovernanceKeyBackfill } from '../../../../../workers/governance-key-backfill'
import { clientAddress } from '../../../../../utils/client-address'

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  // why(rls): the worker deliberately stays on the request lane, under the caller's RLS context.
  return withRequestRls(event, async (tx) => {
    const result = await runGovernanceKeyBackfill(tx)
    await recordAuditEvent(tx, {
      eventType: 'governance-unresolved-recheck',
      actorTeammateId: caller.teammateId,
      subjectKind: 'governance_key_backfill',
      subjectId: null,
      payload: result,
      ipAddress: ip,
      userAgent: ua,
    })
    return result
  })
})
