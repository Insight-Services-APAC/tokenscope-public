import { defineEventHandler } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../../auth/rbac'
import { requireReportScope, costCentreScopeOpts } from '../../../../../auth/report-scope'
import { withRequestRls } from '../../../../../db/request-rls'
import { withReportCache, identityKey, normalizedQuery } from '../../../../../reporting/report-cache'
import { resolveReportWindow, DATE_REGEX } from '../../../../../reporting/params'
import {
  resolveCostCentreDrill,
  fetchCostCentreSpendTrend,
  fetchCostCentreActiveTrend,
  fetchCostCentreUsageWeeklyLanes,
  fetchCostCentreDailyMetrics,
} from '../../../../../reporting/cost-centres'
import { buildPerDeveloperSeries } from '../../../../../../shared/reports/per-developer'
import { requestClock } from '../../../../../utils/request-clock'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import { getValidated } from '../../../../../utils/validated-body'
import { MONTH_REGEX } from '../../../../../utils/period'

const Query = z.object({
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DATE_REGEX).optional(),
  to: z.string().regex(DATE_REGEX).optional(),
})

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const ccId = requireUuidParam(event, 'ccId', 'Business Unit id')
  const query = await getValidated(event, Query)
  const clock = requestClock(event)
  const win = resolveReportWindow(query, { now: new Date(clock.now) })

  const { grants, cc } = await withRequestRls(event, async (tx) => {
    const { grants } = await requireReportScope(event, tx, 'cost-centre')
    const cc = await resolveCostCentreDrill(tx, session, ccId, costCentreScopeOpts(session, grants))
    return { grants, cc }
  })

  return await withReportCache(
    event,
    [
      'cost-centres/trend',
      `cc:${cc.id}`,
      normalizedQuery(query),
      identityKey(session),
      `grant:${grants.costCentre}`,
      clock.settledThrough,
    ],
    () =>
      withRequestRls(event, async (tx) => {
        const [trend, activeTrend, usageWeeklyLanes, daily] = await Promise.all([
          fetchCostCentreSpendTrend(tx, cc.id, win),
          fetchCostCentreActiveTrend(tx, cc.id, win),
          fetchCostCentreUsageWeeklyLanes(tx, cc.id, win),
          fetchCostCentreDailyMetrics(tx, cc.id, win, clock),
        ])
        const window = { from: win.from, to: win.to }
        return {
          window,
          windowDays: trend.windowDays,
          series: trend.series,
          activeTrend: { window, series: activeTrend },
          usageWeeklyLanes,
          perDeveloper: buildPerDeveloperSeries(daily, window),
        }
      }),
  )
})
