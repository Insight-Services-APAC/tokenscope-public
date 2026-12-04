import { defineEventHandler } from 'h3'
import { requireAuth } from '../../../../../auth/rbac'
import { requireReportScope, costCentreScopeOpts } from '../../../../../auth/report-scope'
import { requireM365Preview } from '../../../../../m365/gate'
import { withRequestRls } from '../../../../../db/request-rls'
import { resolveCostCentreDrill } from '../../../../../reporting/cost-centres'
import { requestClock } from '../../../../../utils/request-clock'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import { connectedTenant } from '../../../../../m365/tenant'
import { addDays } from '../../../../../m365/days'
import { unitLimitCount } from '../../../../../m365/limit-count'

export default defineEventHandler(async (event) => {
  await requireM365Preview(event)
  const session = await requireAuth(event)
  const ccId = requireUuidParam(event, 'ccId', 'Business Unit id')
  const clock = requestClock(event)
  const monthStart = `${clock.today.slice(0, 7)}-01`
  const lastDay = addDays(clock.today, -1)
  return await withRequestRls(event, async (tx) => {
    const { grants } = await requireReportScope(event, tx, 'cost-centre')
    await resolveCostCentreDrill(tx, session, ccId, costCentreScopeOpts(session, grants))
    const connected = (await connectedTenant(tx)) !== null
    const count = !connected || lastDay < monthStart ? null : await unitLimitCount(tx, ccId, monthStart, lastDay, clock.now)
    return { month: clock.today.slice(0, 7), count }
  })
})
