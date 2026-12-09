import { defineEventHandler } from 'h3'
import { z } from 'zod'
import { requireReportScope } from '../../../../auth/report-scope'
import { requireAuth } from '../../../../utils/auth'
import { withRequestRls } from '../../../../db/request-rls'
import { fyStartMonth } from '../../../../db/financial-year'
import { withReportCache, identityKey, normalizedQuery } from '../../../../reporting/report-cache'
import { fetchCostOfPursuitForYear } from '../../../../reporting/cost-of-pursuit'
import { requestClock } from '../../../../utils/request-clock'
import { getValidated } from '../../../../utils/validated-body'
import { resolveFinancialCalendar } from '../../../../../shared/reports/financial-year'

const Query = z.object({
  region: z.string().uuid().optional(),
})

// why(rbac): finance readers hold the finance report grant, as on the rest of the Finance tab; the optional region narrows the read in SQL, and the answer is by project and outcome only.
export default defineEventHandler(async (event) => {
  const query = await getValidated(event, Query)
  const clock = requestClock(event)

  await withRequestRls(event, (tx) => requireReportScope(event, tx, 'finance'))
  const session = await requireAuth(event)

  return await withReportCache(
    event,
    ['finance-cost-of-pursuit', normalizedQuery(query), identityKey(session)],
    () =>
      withRequestRls(event, async (tx) => {
        const fy = resolveFinancialCalendar(clock.today, await fyStartMonth(tx))
        return await fetchCostOfPursuitForYear(tx, fy, clock.settledThrough, query.region ?? null)
      }),
  )
})
