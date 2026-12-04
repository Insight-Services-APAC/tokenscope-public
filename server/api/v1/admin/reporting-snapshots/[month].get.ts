import { defineEventHandler } from 'h3'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { requireMonthParam } from '../../../../utils/require-month-param'
import { reportingSnapshotDelta } from '../../../../governance/reporting-snapshot'

export default defineEventHandler(async (event) => {
  // why(rbac): the snapshot spans the whole company with no region column or RLS clamp, so a region admin must not read it.
  await requireRole(event, 'platform-admin')
  const month = requireMonthParam(event, 'month')
  return withRequestRls(event, async (tx) => {
    return await reportingSnapshotDelta(tx, month)
  })
})
