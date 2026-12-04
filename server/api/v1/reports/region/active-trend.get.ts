import { defineEventHandler, getValidatedQuery } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../utils/auth'
import { withRequestRls } from '../../../../db/request-rls'
import {
  withReportCache,
  identityKey,
  normalizedQuery,
  regionRequestKey,
} from '../../../../reporting/report-cache'
import { resolveReportWindow, DATE_REGEX } from '../../../../reporting/params'
import { resolveRegionRequest, isValidRegionParam } from '../../../../reporting/region-scope'
import { fetchAcrossActiveTrend } from '../../../../reporting/across-regions'
import { fetchRegionalActiveTrend } from '../../../../reporting/regional'
import { MONTH_REGEX } from '../../../../utils/period'
import type { ActiveTrend } from '../../../../../shared/reports/types'

const Query = z.object({
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DATE_REGEX).optional(),
  to: z.string().regex(DATE_REGEX).optional(),
  region: z.string().refine(isValidRegionParam, 'region must be a uuid or "all"').optional(),
  ou: z.string().uuid().optional(),
})

export default defineEventHandler(async (event): Promise<ActiveTrend> => {
  const query = await getValidatedQuery(event, (d) => Query.parse(d))
  const win = resolveReportWindow(query)

  const req = await withRequestRls(event, (tx) =>
    resolveRegionRequest(event, tx, { region: query.region, ou: query.ou }),
  )
  const session = await requireAuth(event)

  return await withReportCache(
    event,
    ['region/active-trend', normalizedQuery(query), identityKey(session), regionRequestKey(req)],
    () =>
      withRequestRls(event, async (tx) => {
        const series =
          req.width === 'all-regions'
            ? await fetchAcrossActiveTrend(tx, win)
            : await fetchRegionalActiveTrend(tx, req.scope, win)
        return { window: { from: win.from, to: win.to }, series }
      }),
  )
})
