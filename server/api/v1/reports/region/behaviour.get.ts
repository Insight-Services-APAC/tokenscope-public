import { defineEventHandler, getValidatedQuery } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../utils/auth'
import { withRequestRls } from '../../../../db/request-rls'
import {
  withReportCache,
  memoizedScan,
  identityKey,
  normalizedQuery,
  regionRequestKey,
} from '../../../../reporting/report-cache'
import { resolveReportWindow, DATE_REGEX } from '../../../../reporting/params'
import { resolveRegionRequest, isValidRegionParam } from '../../../../reporting/region-scope'
import {
  fetchAcrossTierExposure,
  fetchAcrossDailyMetrics,
} from '../../../../reporting/across-regions'
import {
  fetchRegionalTierExposure,
  fetchRegionalDailyMetrics,
} from '../../../../reporting/regional'
import { buildPerDeveloperSeries } from '../../../../../shared/reports/per-developer'
import { MONTH_REGEX } from '../../../../utils/period'
import { requestClock } from '../../../../utils/request-clock'
import type { BehaviourReport } from '../../../../../shared/reports/behaviour'

const Query = z.object({
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DATE_REGEX).optional(),
  to: z.string().regex(DATE_REGEX).optional(),
  region: z.string().refine(isValidRegionParam, 'region must be a uuid or "all"').optional(),
  ou: z.string().uuid().optional(),
})

export default defineEventHandler(async (event): Promise<BehaviourReport> => {
  const query = await getValidatedQuery(event, (d) => Query.parse(d))
  const clock = requestClock(event)
  const win = resolveReportWindow(query, { now: new Date(clock.now) })
  const window = { from: win.from, to: win.to }

  const req = await withRequestRls(event, (tx) =>
    resolveRegionRequest(event, tx, { region: query.region, ou: query.ou }),
  )
  const session = await requireAuth(event)
  const idKey = identityKey(session)

  return await withReportCache(
    event,
    ['region/behaviour', normalizedQuery(query), idKey, regionRequestKey(req)],
    () =>
      withRequestRls(event, async (tx): Promise<BehaviourReport> => {
        if (req.width === 'all-regions') {
          const [exposure, daily] = await Promise.all([
            fetchAcrossTierExposure(tx, win),
            memoizedScan(
              ['across-daily-metrics', idKey, win.startIso, win.endIso, clock.settledThrough],
              () => fetchAcrossDailyMetrics(tx, win, clock),
            ),
          ])
          return {
            window,
            width: 'all-regions' as const,
            region: null,
            exposure,
            perDeveloper: buildPerDeveloperSeries(daily, window),
          }
        }

        const { scope } = req
        const [exposure, daily] = await Promise.all([
          fetchRegionalTierExposure(tx, scope, win),
          memoizedScan(
            ['regional-daily-metrics', idKey, scope.scopeKey, win.startIso, win.endIso, clock.settledThrough],
            () => fetchRegionalDailyMetrics(tx, scope, win, clock),
          ),
        ])
        return {
          window,
          width: 'region' as const,
          region: scope.region,
          exposure,
          perDeveloper: buildPerDeveloperSeries(daily, window),
        }
      }),
  )
})
