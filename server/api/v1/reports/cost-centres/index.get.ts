import { defineEventHandler, getValidatedQuery } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../auth/rbac'
import { requireReportScope, costCentreScopeOpts } from '../../../../auth/report-scope'
import { withRequestRls } from '../../../../db/request-rls'
import {
  withReportCache,
  identityKey,
  normalizedQuery,
} from '../../../../reporting/report-cache'
import { resolveReportWindow, DATE_REGEX } from '../../../../reporting/params'
import {
  fetchVisibleCostCentres,
  fetchCostCentreCards,
  costCentreScope,
  summariseCostCentres,
} from '../../../../reporting/cost-centres'
import { fetchUnitPeopleUsage } from '../../../../reporting/unit-people'
import { previewSwitches } from '../../../../db/preview-features'
import { m365Visible } from '../../../../m365/tenant'
import { providerStatesForWindow } from '../../../../reports/settling'
import { reportCoverageMeta } from '../../../../reports/coverage-meta'
import { fetchUsageFreshness } from '../../../../usage/usage-freshness'
import { copilotChargebackEnabled } from '../../../../reports/copilot-mode'
import { MONTH_REGEX, monthKeyUtc } from '../../../../utils/period'
import { startsOnOwnRegion } from '../../../../../shared/auth/report-visibility'
import type { ReportMeta } from '../../../../../shared/reports/types'

const Query = z.object({
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DATE_REGEX).optional(),
  to: z.string().regex(DATE_REGEX).optional(),
})

export default defineEventHandler(async (event) => {
  await requireAuth(event)
  const query = await getValidatedQuery(event, (d) => Query.parse(d))
  const now = new Date()
  const win = resolveReportWindow(query, { now })
  const metaMonth = win.monthStr ?? monthKeyUtc(new Date(win.startIso))
  const monthCtx = win.isMonth && win.monthStr ? { month: win.monthStr, now } : null
  const copilotChargeback = copilotChargebackEnabled()

  const { grants, ccs, brokenDown, m365 } = await withRequestRls(event, async (tx) => {
    // why(rbac): a denied grant must 403 here, never fall through to an empty 200 list.
    const { session, grants } = await requireReportScope(event, tx, 'cost-centre')
    const ccs = await fetchVisibleCostCentres(tx, costCentreScopeOpts(session, grants))
    const on = await previewSwitches(tx)
    return { grants, ccs, brokenDown: on['ai-budget'], m365: await m365Visible(tx, on['m365-copilot']) }
  })
  const session = await requireAuth(event)

  return await withReportCache(
    event,
    [
      'cost-centres',
      normalizedQuery(query),
      identityKey(session),
      `grant:${grants.costCentre}`,
      `ccs:${ccs.map((c) => c.id).sort().join(',')}`,
      `people-usage:${brokenDown}`,
      `m365:${m365}`,
    ],
    () => withRequestRls(event, async (tx) => {
    const usageFreshness = await fetchUsageFreshness(tx, now)
    const { cards, asOfDate, monthFloor, copilotChargebackPartialMonth } =
      await fetchCostCentreCards(tx, ccs, win, monthCtx, {
        copilotChargeback,
        m365,
      })
    const summary = summariseCostCentres(cards, asOfDate)
    const peopleUsage = brokenDown ? await fetchUnitPeopleUsage(tx, session, ccs.map((c) => c.id), win) : null

    const meta: ReportMeta = {
      month: metaMonth,
      monthFloor: monthFloor ?? metaMonth,
      asOfDate,
      providerStates: providerStatesForWindow(win, now),
      coverage: await reportCoverageMeta(tx),
      usageFreshness,
      scope: 'cost-centre',
      ...(win.isMonth ? {} : { range: { from: win.from, to: win.to } }),
    }

    return {
      meta,
      scope: costCentreScope(ccs, startsOnOwnRegion(session.role) ? session.regionId : null),
      summary,
      cards: peopleUsage
        ? cards.map((c) => {
            const p = peopleUsage.get(c.id)
            return p ? { ...c, peopleUsage: p } : c
          })
        : cards,
      copilotChargebackPartialMonth,
      laneNote:
        'Business Unit burn is usage on the projects each Business Unit leads. Pooled Copilot usage with no Business Unit is excluded here and shown in the finance drill.',
    }
    }),
    { m365 },
  )
})
