import { defineEventHandler } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../../auth/rbac'
import { requireReportScope, costCentreScopeOpts } from '../../../../../auth/report-scope'
import { withRequestRls } from '../../../../../db/request-rls'
import { withReportCache, identityKey, normalizedQuery } from '../../../../../reporting/report-cache'
import { resolveReportWindow, DATE_REGEX } from '../../../../../reporting/params'
import { resolveCostCentreDrill, costCentreRosterScope } from '../../../../../reporting/cost-centres'
import { fetchOverSoftCapGroup } from '../../../../../reporting/engine/over-soft-cap'
import { parsePeoplePage, peoplePageQueryShape } from '../../../../../reporting/engine/people-page'
import { OVER_SOFT_CAP_GROUPS } from '../../../../../../shared/reports/types'
import { requestClock } from '../../../../../utils/request-clock'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import { getValidated } from '../../../../../utils/validated-body'
import { MONTH_REGEX } from '../../../../../utils/period'

const Query = z.object({
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DATE_REGEX).optional(),
  to: z.string().regex(DATE_REGEX).optional(),
  group: z.enum(OVER_SOFT_CAP_GROUPS),
  ...peoplePageQueryShape,
})

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const ccId = requireUuidParam(event, 'ccId', 'Business Unit id')
  const query = await getValidated(event, Query)
  const peopleReq = parsePeoplePage(query)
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
      'cost-centres/over-soft-cap',
      `cc:${cc.id}`,
      normalizedQuery(query),
      identityKey(session),
      `grant:${grants.costCentre}`,
      clock.settledThrough,
    ],
    () =>
      withRequestRls(event, async (tx) => {
        const page = await fetchOverSoftCapGroup(tx, await costCentreRosterScope(tx, cc.id), win, query.group, peopleReq)
        return { group: query.group, rows: page.rows, people: page.people }
      }),
  )
})
