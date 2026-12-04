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
  fetchAcrossTrend,
  fetchAcrossChargebackTrend,
  fetchAcrossChargebackLaneTrend,
  fetchAcrossUsageWeeklyLanes,
} from '../../../../reporting/across-regions'
import {
  fetchRegionalTrend,
  fetchRegionalChargebackTrend,
  fetchRegionalChargebackLaneTrend,
  fetchRegionalUsageWeeklyLanes,
} from '../../../../reporting/regional'
import { MONTH_REGEX, monthKeyUtc } from '../../../../utils/period'
import { requestClock } from '../../../../utils/request-clock'

const Query = z.object({
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DATE_REGEX).optional(),
  to: z.string().regex(DATE_REGEX).optional(),
  region: z.string().refine(isValidRegionParam, 'region must be a uuid or "all"').optional(),
  ou: z.string().uuid().optional(),
})

export default defineEventHandler(async (event) => {
  const query = await getValidatedQuery(event, (d) => Query.parse(d))
  const clock = requestClock(event)
  const win = resolveReportWindow(query, { now: new Date(clock.now) })
  const month = win.monthStr ?? monthKeyUtc(new Date(win.startIso))

  const req = await withRequestRls(event, (tx) =>
    resolveRegionRequest(event, tx, { region: query.region, ou: query.ou }),
  )
  const session = await requireAuth(event)
  const idKey = identityKey(session)

  return await withReportCache(
    event,
    ['region/trend', normalizedQuery(query), idKey, regionRequestKey(req)],
    () => withRequestRls(event, async (tx) => {
    if (req.width === 'all-regions') {
      const [
        series,
        chargeSeries,
        chargeLanes,
        usageWeeklyLanes,
      ] = await Promise.all([
        fetchAcrossTrend(tx, win),
        memoizedScan(
          ['across-charge-trend', idKey, win.startIso, win.endIso, clock.settledThrough],
          () => fetchAcrossChargebackTrend(tx, win, clock),
        ),
        fetchAcrossChargebackLaneTrend(tx, win),
        fetchAcrossUsageWeeklyLanes(tx, win),
      ])
      return {
        month,
        width: 'all-regions' as const,
        region: null,
        window: { from: win.from, to: win.to },
        series,
        chargeSeries,
        chargeLanes,
        usageWeeklyLanes,
        ...(win.isMonth ? {} : { range: { from: win.from, to: win.to } }),
      }
    }

    const { scope } = req
    const [{ series, windowDays }, chargeSeries, chargeLanes, usageWeeklyLanes] =
      await Promise.all([
        fetchRegionalTrend(tx, scope, win),
        memoizedScan(
          ['regional-charge-trend', idKey, scope.scopeKey, win.startIso, win.endIso, clock.settledThrough],
          () => fetchRegionalChargebackTrend(tx, scope, win, clock),
        ),
        fetchRegionalChargebackLaneTrend(tx, scope, win),
        fetchRegionalUsageWeeklyLanes(tx, scope, win),
      ])
    return {
      month,
      width: 'region' as const,
      region: scope.region,
      window: { from: win.from, to: win.to },
      windowDays,
      series,
      chargeSeries,
      chargeLanes,
      usageWeeklyLanes,
      ...(win.isMonth ? {} : { range: { from: win.from, to: win.to } }),
    }
    }),
  )
})
