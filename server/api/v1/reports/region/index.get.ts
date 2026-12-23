import { defineEventHandler, getValidatedQuery } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../utils/auth'
import { withRequestRls } from '../../../../db/request-rls'
import { m365VisibleNow } from '../../../../m365/tenant'
import { batchedReads } from '../../../../db/batched-reads'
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
  fetchAcrossKpis,
  fetchAcrossRegionCards,
  fetchAcrossChargebackByRegion,
  fetchProviderSplit,
  fetchAcrossDailyMetrics,
  fetchAcrossUsageBudgetCoverage,
  fetchAcrossChargebackTrend,
  fetchAcrossChargebackLanes,
  fetchAcrossPerPerson,
} from '../../../../reporting/across-regions'
import {
  fetchRegionalKpis,
  fetchRegionalPractices,
  fetchRegionalChargebackByCostCentre,
  fetchRegionalDailyMetrics,
  fetchRegionalUsageBudgetCoverage,
  fetchRegionalChargebackTrend,
  fetchRegionalChargebackLanes,
  fetchRegionalVendorSplit,
  fetchRegionalProviderSplit,
  fetchRegionalExceptions,
  fetchRegionalPerPerson,
} from '../../../../reporting/regional'
import { forecastForMonth } from '../../../../reports/forecast'
import { providerStatesForWindow } from '../../../../reports/settling'
import { reportCoverageMeta } from '../../../../reports/coverage-meta'
import { copilotChargebackEnabled, copilotFinanceMode } from '../../../../reports/copilot-mode'
import { resolveVelocitySpikeThreshold } from '../../../../reports/velocity'
import { githubChargeability, githubNotChargeableNote } from '../../../../billed/github-chargeability'
import { MONTH_REGEX, monthKeyUtc } from '../../../../utils/period'
import { requestClock } from '../../../../utils/request-clock'
import type { ReportMeta } from '../../../../../shared/reports/types'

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
  const now = new Date(clock.now)
  const win = resolveReportWindow(query, { now })
  const metaMonth = win.monthStr ?? monthKeyUtc(new Date(win.startIso))
  const copilotChargeback = copilotChargebackEnabled()
  const momMonthRange = win.isMonth ? win.monthRange : null

  const { req, m365 } = await withRequestRls(event, async (tx) => {
    const req = await resolveRegionRequest(event, tx, { region: query.region, ou: query.ou })
    const m365 = await m365VisibleNow(tx)
    return { req, m365 }
  })
  const m365Key = `m365:${m365}`
  const session = await requireAuth(event)
  const idKey = identityKey(session)

  return await withReportCache(
    event,
    ['region', normalizedQuery(query), idKey, regionRequestKey(req), m365Key],
    () => withRequestRls(event, async (rtx) => {
    const tx = batchedReads(rtx)
    const selector = {
      regionOptions: req.regionOptions,
      allRegionsAvailable: req.allRegionsAvailable,
    }

    if (req.width === 'all-regions') {
      const [
        kpis,
        regionCards,
        chargebackByRegion,
        providerSplit,
        dailyMetrics,
        budgetCoverage,
        chargeDaily,
        chargebackLanes,
        coverage,
        copilotChargeability,
      ] = await Promise.all([
        fetchAcrossKpis(tx, win, { copilotChargeback, momMonthRange, now }),
        fetchAcrossRegionCards(tx, win, { copilotChargeback }),
        fetchAcrossChargebackByRegion(tx, win, { copilotChargeback }),
        fetchProviderSplit(tx, win),
        memoizedScan(
          ['across-daily-metrics', idKey, win.startIso, win.endIso, clock.settledThrough, m365Key],
          () => fetchAcrossDailyMetrics(tx, win, clock),
        ),
        fetchAcrossUsageBudgetCoverage(tx, win),
        memoizedScan(
          ['across-charge-trend', idKey, win.startIso, win.endIso, clock.settledThrough, m365Key],
          () => fetchAcrossChargebackTrend(tx, win, clock),
        ),
        fetchAcrossChargebackLanes(tx, win, { copilotChargeback }),
        reportCoverageMeta(tx),
        githubChargeability(tx),
      ])
      const perPerson = await fetchAcrossPerPerson(tx, win, {
        momMonthRange,
        asOfDate: kpis.asOfDate,
      })

      const asOf = kpis.asOfDate ? new Date(`${kpis.asOfDate}T00:00:00.000Z`) : null
      const forecast =
        win.isMonth && win.monthStr && !kpis.m365DollarsIncomplete
          ? forecastForMonth({
              requestedMonth: win.monthStr,
              now,
              asOf,
              meteredMtdUsd: kpis.genuineUsd,
            })
          : null

      const meta: ReportMeta = {
        month: metaMonth,
        monthFloor: kpis.monthFloor ?? metaMonth,
        asOfDate: kpis.asOfDate,
        settledThrough: clock.settledThrough,
        providerStates: providerStatesForWindow(win, now),
        coverage,
        scope: 'region',
        ...(win.isMonth ? {} : { range: { from: win.from, to: win.to } }),
      }

      return {
        meta,
        width: 'all-regions' as const,
        region: null,
        ...selector,
        kpis: {
          genuineUsd: kpis.genuineUsd,
          chargeableUsd: kpis.chargeableUsd,
          anthropicChargeableUsd: kpis.anthropicChargeableUsd,
          ...(kpis.openaiChargeableUsd === undefined ? {} : { openaiChargeableUsd: kpis.openaiChargeableUsd }),
          ...(kpis.chargeIncomplete ? { chargeIncomplete: kpis.chargeIncomplete } : {}),
          tokens: kpis.tokens,
          activeUsers: kpis.activeUsers,
          momDeltaPct: kpis.momDeltaPct,
          chargeMomDeltaPct: kpis.chargeMomDeltaPct,
          avgPerUserUsd: kpis.avgPerUserUsd,
          billedTeammates: kpis.billedTeammates,
          billedTokens: kpis.billedTokens,
          avgChargePerBilledUser: kpis.avgChargePerBilledUser,
        },
        copilot: {
          mode: copilotFinanceMode(),
          pending: !copilotChargeback,
          noChargeableOrg: githubNotChargeableNote(copilotChargeability),
          partialMonthUnavailable: kpis.copilotPartialMonthUnavailable,
          chargeableUsd:
            copilotChargeback && !kpis.copilotPartialMonthUnavailable
              ? kpis.copilotChargeableUsd
              : null,
        },
        chargebackProviderSplit: {
          anthropicUsd: kpis.anthropicChargeableUsd,
          ...(kpis.openaiChargeableUsd === undefined ? {} : { openaiUsd: kpis.openaiChargeableUsd }),
          ...(kpis.chargeIncomplete ? { chargeIncomplete: kpis.chargeIncomplete } : {}),
          copilotUsd:
            copilotChargeback && !kpis.copilotPartialMonthUnavailable
              ? kpis.copilotChargeableUsd
              : null,
          partialMonthUnavailable: kpis.copilotPartialMonthUnavailable,
        },
        providerSplit,
        dailyMetrics,
        budgetCoverage,
        chargeDaily,
        chargebackLanes,
        perPerson,
        forecast,
        actualUsd: kpis.genuineUsd,
        regionCards,
        chargebackByRegion,
      }
    }

    const { scope } = req
    const [
      kpis,
      practices,
      chargebackByCostCentre,
      vendorSplit,
      providerSplit,
      dailyMetrics,
      budgetCoverage,
      chargeDaily,
      chargebackLanes,
      threshold,
      coverage,
      copilotChargeability,
    ] = await Promise.all([
      fetchRegionalKpis(tx, scope, win, { copilotChargeback, momMonthRange, now }),
      scope.ou ? [] : fetchRegionalPractices(tx, scope, win),
      scope.ou ? [] : fetchRegionalChargebackByCostCentre(tx, scope, win, { copilotChargeback }),
      scope.ou ? fetchRegionalVendorSplit(tx, scope, win) : null,
      fetchRegionalProviderSplit(tx, scope, win),
      memoizedScan(
        ['regional-daily-metrics', idKey, scope.scopeKey, win.startIso, win.endIso, clock.settledThrough, m365Key],
        () => fetchRegionalDailyMetrics(tx, scope, win, clock),
      ),
      fetchRegionalUsageBudgetCoverage(tx, scope, win),
      memoizedScan(
        ['regional-charge-trend', idKey, scope.scopeKey, win.startIso, win.endIso, clock.settledThrough, m365Key],
        () => fetchRegionalChargebackTrend(tx, scope, win, clock),
      ),
      fetchRegionalChargebackLanes(tx, scope, win, { copilotChargeback }),
      resolveVelocitySpikeThreshold(tx, scope.effectiveRegionId),
      reportCoverageMeta(tx),
      githubChargeability(tx),
    ])

    const asOf = kpis.asOfDate ? new Date(`${kpis.asOfDate}T00:00:00.000Z`) : null
    const forecast =
      win.isMonth && win.monthStr && !kpis.m365DollarsIncomplete
        ? forecastForMonth({ requestedMonth: win.monthStr, now, asOf, meteredMtdUsd: kpis.genuineUsd })
        : null

    const [perPerson, exceptions] = await Promise.all([
      fetchRegionalPerPerson(tx, scope, win, {
        momMonthRange,
        asOfDate: kpis.asOfDate,
      }),
      fetchRegionalExceptions(tx, scope, threshold, now),
    ])

    const meta: ReportMeta = {
      month: metaMonth,
      monthFloor: kpis.monthFloor ?? metaMonth,
      asOfDate: kpis.asOfDate,
      settledThrough: clock.settledThrough,
      providerStates: providerStatesForWindow(win, now),
      coverage,
      scope: 'region',
      ...(win.isMonth ? {} : { range: { from: win.from, to: win.to } }),
    }

    return {
      meta,
      width: 'region' as const,
      region: scope.region,
      ...selector,
      drill: scope.ou
        ? { ouId: scope.ou.id, code: scope.ou.code, displayName: scope.ou.displayName }
        : null,
      kpis: {
        genuineUsd: kpis.genuineUsd,
        chargeableUsd: kpis.chargeableUsd,
        anthropicChargeableUsd: kpis.anthropicChargeableUsd,
        ...(kpis.openaiChargeableUsd === undefined ? {} : { openaiChargeableUsd: kpis.openaiChargeableUsd }),
        ...(kpis.chargeIncomplete ? { chargeIncomplete: kpis.chargeIncomplete } : {}),
        tokens: kpis.tokens,
        activeUsers: kpis.activeUsers,
        momDeltaPct: kpis.momDeltaPct,
        chargeMomDeltaPct: kpis.chargeMomDeltaPct,
        billedTeammates: kpis.billedTeammates,
        billedTokens: kpis.billedTokens,
        avgChargePerBilledUser: kpis.avgChargePerBilledUser,
      },
      copilot: {
        mode: copilotFinanceMode(),
        pending: !copilotChargeback,
        noChargeableOrg: githubNotChargeableNote(copilotChargeability),
        partialMonthUnavailable: kpis.copilotPartialMonthUnavailable,
        chargeableUsd:
          copilotChargeback && !kpis.copilotPartialMonthUnavailable
            ? kpis.copilotChargeableUsd
            : null,
      },
      chargebackProviderSplit: {
        anthropicUsd: kpis.anthropicChargeableUsd,
        ...(kpis.openaiChargeableUsd === undefined ? {} : { openaiUsd: kpis.openaiChargeableUsd }),
        ...(kpis.chargeIncomplete ? { chargeIncomplete: kpis.chargeIncomplete } : {}),
        copilotUsd:
          copilotChargeback && !kpis.copilotPartialMonthUnavailable
            ? kpis.copilotChargeableUsd
            : null,
        partialMonthUnavailable: kpis.copilotPartialMonthUnavailable,
      },
      chargebackLanes,
      providerSplit,
      dailyMetrics,
      budgetCoverage,
      chargeDaily,
      perPerson,
      forecast,
      actualUsd: kpis.genuineUsd,
      practices,
      chargebackByCostCentre,
      vendorSplit,
      exceptions,
      velocityThreshold: threshold,
    }
    }),
    { m365 },
  )
})
