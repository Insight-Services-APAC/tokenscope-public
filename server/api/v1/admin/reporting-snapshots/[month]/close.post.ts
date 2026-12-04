import { defineEventHandler, createError, getHeader } from 'h3'
import { requireRole } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { requireMonthParam } from '../../../../../utils/require-month-param'
import { closeReportingSnapshot, ReportingSnapshotError } from '../../../../../governance/reporting-snapshot'
import { clientAddress } from '../../../../../utils/client-address'

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const month = requireMonthParam(event, 'month')
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return withRequestRls(event, async (tx) => {
    try {
      const result = await closeReportingSnapshot(tx, {
        periodMonth: month,
        actorTeammateId: caller.teammateId,
        ipAddress: ip,
        userAgent: ua,
      })
      return result
    } catch (err) {
      if (err instanceof ReportingSnapshotError) {
        throw createError({
          statusCode: 409,
          statusMessage: 'Snapshot already recorded',
          data: {
            type: 'https://tokenscope.example.com/errors/reporting-snapshot-close',
            title: 'Snapshot already recorded',
            status: 409,
            detail: err.message,
            code: err.code,
          },
        })
      }
      throw err
    }
  })
})
