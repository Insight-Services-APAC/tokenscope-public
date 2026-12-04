import { defineEventHandler } from 'h3'
import { requireRole } from '../../../../../../auth/rbac'
import { withRequestRls } from '../../../../../../db/request-rls'
import { requireUuidParam } from '../../../../../../utils/require-uuid-param'
import { listCopilotRatePlans } from '../../../../../../governance/copilot-rate-plan'
import { requestClock } from '../../../../../../utils/request-clock'
import { utcMonthOf } from '../../../../../../../shared/reports/clock'

export default defineEventHandler(async (event) => {
  await requireRole(event, 'platform-admin')
  const id = requireUuidParam(event, 'id', 'provider-enterprise id')
  return withRequestRls(event, async (tx) => {
    const plans = await listCopilotRatePlans(tx, id, utcMonthOf(requestClock(event).today))
    return { plans, total: plans.length }
  })
})
