import { defineEventHandler, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../auth/rbac'
import { assertSameOrigin } from '../../../auth/csrf'
import { withRequestRls } from '../../../db/request-rls'
import { recordAuditEvent } from '../../../db/audit'
import { BASE_ALLOWANCE_KEY, forgetRequestAllowance, requireAllowanceAdmin, savedBaseAllowance } from '../../../utils/base-allowance'
import { baseAllowanceReading } from '../../../utils/base-allowance-setting'
import { clientAddress } from '../../../utils/client-address'
import { resetReportCache } from '../../../reporting/report-cache'

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)
  requireAllowanceAdmin(caller.role)

  const result = await withRequestRls(event, async (tx) => {
    // why(invariant): saves and resets queue on one lock, so each audit row's before is the value it replaced.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${BASE_ALLOWANCE_KEY}, 0))`)
    const before = await savedBaseAllowance(tx)
    forgetRequestAllowance(tx)
    if (before) {
      await tx.execute(sql`
        DELETE FROM governance_setting WHERE key = ${BASE_ALLOWANCE_KEY} AND scope_type = 'platform'
      `)
      await recordAuditEvent(tx, {
        eventType: 'governance-setting-cleared',
        actorTeammateId: caller.teammateId,
        subjectKind: 'platform',
        subjectId: null,
        payload: { key: BASE_ALLOWANCE_KEY, scope: 'platform', region_id: null, before: before.value_usd, after: null },
        ipAddress: clientAddress(event) ?? null,
        userAgent: getHeader(event, 'user-agent') ?? null,
      })
    }
    return { base_allowance: await baseAllowanceReading(tx) }
  })
  // why(invariant): cached report answers drop only after the commit, so the Business Unit drill and soft-cap lists read the new figure.
  resetReportCache()
  return result
})
