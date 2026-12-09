import { defineEventHandler } from 'h3'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { requireMonthParam } from '../../../../utils/require-month-param'
import { requestClock } from '../../../../utils/request-clock'
import { recordingReadiness } from '../../../../governance/recording-readiness'

export default defineEventHandler(async (event) => {
  // why(rbac): recording is a platform-admin act and the checks read whole-company bills, so they are scoped the same way as the record route.
  await requireRole(event, 'platform-admin')
  const month = requireMonthParam(event, 'month')
  const clock = requestClock(event)
  return withRequestRls(event, (tx) => recordingReadiness(tx, month, clock), { isolationLevel: 'repeatable read' })
})
