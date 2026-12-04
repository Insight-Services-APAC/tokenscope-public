import { defineEventHandler, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { readValidated } from '../../../../utils/validated-body'
import { resetReportCache } from '../../../../reporting/report-cache'
import { JOB_FUNCTION_FIELDS } from '../../../../../shared/reports/reporting-line'
import { clientAddress } from '../../../../utils/client-address'

const Body = z.object({ jobFunctionField: z.enum(JOB_FUNCTION_FIELDS) })

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const body = await readValidated(event, Body)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  const result = await withRequestRls(event, async (tx) => {
    // why(invariant): lock the setting row first, the same order as the roster refresh's rebuild, so the two writers cannot deadlock.
    const [before] = [
      ...(await tx.execute<{ field: string }>(sql`SELECT job_function_field AS field FROM reporting_line_setting WHERE singleton FOR UPDATE`)),
    ]
    await tx.execute(sql`
      UPDATE reporting_line_setting
         SET job_function_field = ${body.jobFunctionField}, updated_at = now(), updated_by = ${caller.teammateId}::uuid
       WHERE singleton`)
    const [built] = [...(await tx.execute<{ n: number }>(sql`SELECT rebuild_reporting_lines() AS n`))]
    const [stamp] = [...(await tx.execute<{ at: string }>(sql`SELECT built_at::text AS at FROM reporting_line_setting WHERE singleton`))]
    await recordAuditEvent(tx, {
      eventType: 'reporting-line-setting-updated',
      actorTeammateId: caller.teammateId,
      subjectKind: 'platform',
      payload: { from: before?.field ?? null, to: body.jobFunctionField, people: built?.n ?? 0 },
      ipAddress: ip,
      userAgent: ua,
    })
    return { jobFunctionField: body.jobFunctionField, people: built?.n ?? 0, builtAt: stamp?.at ?? null }
  })
  // why(invariant): the cached report answers are dropped only after the commit, so no request re-caches the old groups.
  resetReportCache()
  return result
})
