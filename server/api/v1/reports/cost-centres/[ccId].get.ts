import { defineEventHandler } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../auth/rbac'
import { requireReportScope, costCentreScopeOpts } from '../../../../auth/report-scope'
import { withRequestRls } from '../../../../db/request-rls'
import { batchedReads } from '../../../../db/batched-reads'
import {
  withReportCache,
  identityKey,
  normalizedQuery,
} from '../../../../reporting/report-cache'
import { resolveReportWindow, DATE_REGEX } from '../../../../reporting/params'
import {
  resolveCostCentreDrill,
  fetchCostCentreBurnDrill,
  fetchCostCentreBurnDrivers,
  fetchCostCentreSplits,
  fetchCostCentreHeroes,
  fetchCostCentreAllocation,
  costCentreRosterScope,
  fetchCostCentreTierExposure,
  fetchCostCentreKpis,
  fetchCostCentrePerPerson,
  fetchCostCentreDailyMetrics,
  fetchCostCentreChargebackTrend,
  fetchCostCentreUsageBudgetCoverage,
  fetchCostCentreCharge,
  COST_CENTRE_DRILL_AXES,
} from '../../../../reporting/cost-centres'
import { parsePeoplePage, peoplePageQueryShape } from '../../../../reporting/engine/people-page'
import { fetchOverSoftCap } from '../../../../reporting/engine/over-soft-cap'
import { githubChargeability, githubNotChargeableNote } from '../../../../billed/github-chargeability'
import { copilotChargebackEnabled } from '../../../../reports/copilot-mode'
import { requestClock } from '../../../../utils/request-clock'
import { requireUuidParam } from '../../../../utils/require-uuid-param'
import { getValidated } from '../../../../utils/validated-body'
import { forecastForMonth } from '../../../../reports/forecast'
import { fetchUnitPeopleUsage } from '../../../../reporting/unit-people'
import { previewSwitches } from '../../../../db/preview-features'
import { m365Visible } from '../../../../m365/tenant'
import { providerStatesForWindow } from '../../../../reports/settling'
import { reportCoverageMeta } from '../../../../reports/coverage-meta'
import { fetchUsageFreshness } from '../../../../usage/usage-freshness'
import { MONTH_REGEX, monthKeyUtc } from '../../../../utils/period'
import type { ReportMeta } from '../../../../../shared/reports/types'
import { isSplitAxis } from '../../../../../shared/reports/split-axes'
import { workspacesIn } from '../../../../reporting/finance-openai'
import { addCharges, knownCharge } from '../../../../usage/spend/charge'

const Query = z.object({
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DATE_REGEX).optional(),
  to: z.string().regex(DATE_REGEX).optional(),
  axis: z.enum(COST_CENTRE_DRILL_AXES).default('project'),
  ...peoplePageQueryShape,
})

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const ccId = requireUuidParam(event, 'ccId', 'Business Unit id')
  const query = await getValidated(event, Query)
  const peopleReq = parsePeoplePage(query)
  const clock = requestClock(event)
  const now = new Date(clock.now)
  const win = resolveReportWindow(query, { now })
  const month = win.monthStr ?? monthKeyUtc(new Date(win.startIso))
  const momMonthRange = win.isMonth ? win.monthRange : null

  const { grants, cc, brokenDown, m365 } = await withRequestRls(event, async (tx) => {
    const { grants } = await requireReportScope(event, tx, 'cost-centre')
    // why(security): absent and foreign ids both answer 404, so other regions' Business Unit ids cannot be probed.
    const cc = await resolveCostCentreDrill(tx, session, ccId, costCentreScopeOpts(session, grants))
    const on = await previewSwitches(tx)
    return { grants, cc, brokenDown: on['ai-budget'], m365: await m365Visible(tx, on['m365-copilot']) }
  })

  return await withReportCache(
    event,
    [
      'cost-centres/drill',
      `cc:${cc.id}`,
      normalizedQuery(query),
      identityKey(session),
      `grant:${grants.costCentre}`,
      clock.settledThrough,
      `people-usage:${brokenDown}`,
      `m365:${m365}`,
    ],
    () => withRequestRls(event, async (rtx) => {
    const tx = batchedReads(rtx)
    const [usageFreshness, burn, allocationUsd, overSoftCap, exposure, kpis, dailyMetrics, chargeDaily, budgetCoverage, peopleUsage] =
      await Promise.all([
        fetchUsageFreshness(tx, now),
        fetchCostCentreBurnDrill(tx, cc.id, win),
        fetchCostCentreAllocation(tx, cc.id, win),
        costCentreRosterScope(tx, cc.id).then((roster) => fetchOverSoftCap(tx, roster, win)),
        fetchCostCentreTierExposure(tx, cc.id, win),
        fetchCostCentreKpis(tx, cc.id, win, {
          copilotChargeback: copilotChargebackEnabled(),
          momMonthRange,
          now,
        }),
        fetchCostCentreDailyMetrics(tx, cc.id, win, clock),
        fetchCostCentreChargebackTrend(tx, cc.id, win, clock),
        fetchCostCentreUsageBudgetCoverage(tx, cc.id, win, cc.displayName),
        brokenDown
          ? fetchUnitPeopleUsage(tx, session, [cc.id], win).then((byUnit) => byUnit.get(cc.id) ?? null)
          : Promise.resolve(null),
      ])
    const [heroes, splits, perPerson, charge] = await Promise.all([
      fetchCostCentreHeroes(tx, cc.id, win, burn.burnUsd, peopleReq),
      fetchCostCentreSplits(tx, cc.id, win),
      fetchCostCentrePerPerson(tx, cc.id, win, { momMonthRange, asOfDate: kpis.asOfDate }),
      fetchCostCentreCharge(tx, cc.id, win, {
        copilotChargeback: copilotChargebackEnabled(),
        // why(invariant): only OpenAI can lack a price, so the page's own flag is this part's too.
        person: addCharges(knownCharge(kpis.anthropicChargeableUsd), { usd: kpis.openaiChargeableUsd ?? 0, complete: !kpis.chargeIncomplete }),
      }),
    ])
    // why(provider): on the credits plan OpenAI gives no dollars, so a unit that used Codex says why nothing is charged for it.
    const openaiCredits =
      kpis.openaiChargeableUsd === undefined && burn.vendor.codexUsd > 0 && (await workspacesIn(tx, win.startIso.slice(0, 10))).plan === 'credits'
    const drivers =
      query.axis === 'project'
        ? heroes.budgets
        : query.axis === 'teammate'
          ? heroes.people
          : isSplitAxis(query.axis)
            ? splits[query.axis]
            : await fetchCostCentreBurnDrivers(tx, cc.id, win, query.axis, burn.burnUsd)
    const [coverage, copilotChargeability] = await Promise.all([reportCoverageMeta(tx), githubChargeability(tx)])
    const asOf = kpis.asOfDate ? new Date(`${kpis.asOfDate}T00:00:00.000Z`) : null
    const forecast =
      win.isMonth && win.monthStr && !kpis.genuineLowerBound
        ? forecastForMonth({
            requestedMonth: win.monthStr,
            now,
            asOf,
            meteredMtdUsd: kpis.genuineUsd,
          })
        : null

    const meta: ReportMeta = {
      month,
      monthFloor: month,
      asOfDate: burn.asOf,
      providerStates: providerStatesForWindow(win, now),
      coverage,
      usageFreshness,
      settledThrough: clock.settledThrough,
      scope: 'cost-centre',
      ...(win.isMonth ? {} : { range: { from: win.from, to: win.to } }),
    }

    return {
      meta,
      cc: { id: cc.id, code: cc.code, displayName: cc.displayName, regionCode: cc.regionCode },
      burnUsd: burn.burnUsd,
      ...(kpis.genuineLowerBound ? { burnLowerBound: true as const } : {}),
      chargeUsd: charge.chargeUsd,
      ...(charge.chargeIncomplete ? { chargeIncomplete: charge.chargeIncomplete } : {}),
      copilotChargebackPartialMonth: charge.copilotChargebackPartialMonth,
      ...(openaiCredits ? { openaiPlan: 'credits' as const } : {}),
      vendor: burn.vendor,
      allocationUsd,
      overSoftCap,
      axis: query.axis,
      headlineUsd: drivers.headlineUsd,
      denominatorLabel: drivers.denominatorLabel,
      ...(drivers.axisNote ? { axisNote: drivers.axisNote } : {}),
      rows: drivers.rows,
      budgets: heroes.budgets,
      people: heroes.people,
      splits,
      exposure,
      kpis: {
        genuineUsd: kpis.genuineUsd,
        chargeableUsd: kpis.chargeableUsd,
        ...(kpis.openaiChargeableUsd === undefined
          ? {}
          : { anthropicChargeableUsd: kpis.anthropicChargeableUsd, openaiChargeableUsd: kpis.openaiChargeableUsd }),
        ...(kpis.chargeIncomplete ? { chargeIncomplete: kpis.chargeIncomplete } : {}),
        activeUsers: kpis.activeUsers,
        momDeltaPct: kpis.momDeltaPct,
        chargeMomDeltaPct: kpis.chargeMomDeltaPct,
      },
      copilot: {
        pending: !copilotChargebackEnabled(),
        noChargeableOrg: githubNotChargeableNote(copilotChargeability),
        partialMonthUnavailable: kpis.copilotPartialMonthUnavailable,
        chargeableUsd:
          copilotChargebackEnabled() && !kpis.copilotPartialMonthUnavailable ? kpis.copilotChargeableUsd : null,
      },
      forecast,
      dailyMetrics,
      chargeDaily,
      budgetCoverage,
      perPerson,
      ...(peopleUsage ? { peopleUsage } : {}),
    }
    }, { isolationLevel: 'repeatable read' }),
    { m365 },
  )
})
