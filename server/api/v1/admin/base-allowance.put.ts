import { defineEventHandler, createError, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { readValidated } from '../../../utils/validated-body'
import { requireRole } from '../../../auth/rbac'
import { assertSameOrigin } from '../../../auth/csrf'
import { withRequestRls } from '../../../db/request-rls'
import { recordAuditEvent } from '../../../db/audit'
import { baseAllowanceProblem } from '../../../../shared/usage/base-allowance'
import { BASE_ALLOWANCE_KEY, forgetRequestAllowance, requireAllowanceAdmin, savedBaseAllowance } from '../../../utils/base-allowance'
import { baseAllowanceReading } from '../../../utils/base-allowance-setting'
import { clientAddress } from '../../../utils/client-address'
import { resetReportCache } from '../../../reporting/report-cache'

const Body = z.object({ value_usd: z.number().finite() })

// why(rbac): the allowance is one figure for the whole installation, so only a platform admin sets it; the save is audited like other policy edits.
export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)
  requireAllowanceAdmin(caller.role)
  const body = await readValidated(event, Body)
  const problem = baseAllowanceProblem(body.value_usd)
  if (problem) {
    throw createError({
      statusCode: 400,
      statusMessage: 'Invalid base allowance',
      data: {
        type: 'https://tokenscope.example.com/errors/validation',
        title: 'Invalid base allowance',
        status: 400,
        detail: problem,
      },
    })
  }

  const result = await withRequestRls(event, async (tx) => {
    // why(invariant): saves and resets queue on one lock, so each audit row's before is the value it replaced.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${BASE_ALLOWANCE_KEY}, 0))`)
    const before = await savedBaseAllowance(tx)
    forgetRequestAllowance(tx)
    await tx.execute(sql`
      INSERT INTO governance_setting (key, scope_type, scope_id, value_numeric, updated_by)
      VALUES (${BASE_ALLOWANCE_KEY}, 'platform', NULL, ${body.value_usd}, ${caller.teammateId}::uuid)
      ON CONFLICT (key) WHERE scope_type = 'platform'
      DO UPDATE SET value_numeric = EXCLUDED.value_numeric,
                    updated_by    = EXCLUDED.updated_by,
                    updated_at    = now()
    `)
    await recordAuditEvent(tx, {
      eventType: 'governance-setting-changed',
      actorTeammateId: caller.teammateId,
      subjectKind: 'platform',
      subjectId: null,
      payload: { key: BASE_ALLOWANCE_KEY, scope: 'platform', region_id: null, before: before?.value_usd ?? null, after: body.value_usd },
      ipAddress: clientAddress(event) ?? null,
      userAgent: getHeader(event, 'user-agent') ?? null,
    })
    return { base_allowance: await baseAllowanceReading(tx) }
  })
  // why(invariant): cached report answers drop only after the commit, so the Business Unit drill and soft-cap lists read the new figure.
  resetReportCache()
  return result
})
