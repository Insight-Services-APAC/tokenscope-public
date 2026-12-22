import { consola } from 'consola'
import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { WindowQuery } from '../../../../shared/schemas/usage'
import { parseSpendLens } from '../../../../shared/usage/lens'
import { requireAuth } from '../../../auth/rbac'
import { getValidated } from '../../../utils/validated-body'
import { getDb } from '../../../db'
import { withRequestRls } from '../../../db/request-rls'
import { batchedReads } from '../../../db/batched-reads'
import { baseAllowanceUsd } from '../../../utils/base-allowance'
import { attributionStall } from '../../../usage/attribution-stall'
import {
  getMyProviderFeedFreshness,
  getMyProviderTruthMtd,
  getMyUsage,
  getUnallocatedSummary,
} from '../../../utils/me-queries'
import { buildMeHeadline, buildMeLensDisclosure } from '../../../utils/me-lens'
import { myClaudeQuotaSpendIfPreview } from '../../../usage/me-tool-spend'
import {
  fetchInsightCellsFromWindow,
  fetchProjectAllocations,
  fetchWindowTotals,
} from '../../../usage/consumption'
import { chartWindow, meChart, meModelMix } from '../../../usage/me-usage-spend'
import { runRate } from '../../../usage/projections'
import { fetchCatalog, fetchRateLines, fetchSignalCells } from '../../../usage/insights'
import { providerStatesForWindow } from '../../../reports/settling'
import { reportCoverageMeta } from '../../../reports/coverage-meta'
import { daysInMonthUtc, monthKeyUtc, monthStartIso, MONTH_REGEX } from '../../../utils/period'
import { DATE_REGEX, momPaceWindow, resolveReportWindow } from '../../../reporting/params'
import { contextWindowResidency } from '../../../usage/context-residency'
import { sessionEconomics } from '../../../usage/session-economics'
import { copilotEngagement } from '../../../usage/copilot-engagement'
import {
  completeProjectSpend,
  pageTotalsFreshness,
  projectTotalUsd,
  projectTotalsBasis,
  projectTotalsFreshness,
  type ProjectAssignedFreshness,
} from '../../../usage/complete-spend'
import {
  buildMeHeroTiles,
  dayAxis,
  DELTA_MIN_ELAPSED_DAYS,
  teammateClaudeWindow,
  teammateWindowChargeable,
  teammateWindowDaily,
  teammateWindowDailyForProjects,
  teammateWindowProjects,
  type MeHeroWindowWire,
  type TeammateWindowDaily,
} from '../../../usage/me-usage-window'
import { requestClock } from '../../../utils/request-clock'
import { ackAndTrialRows, composeInsights, insightWindow as insightWindowFor } from '../../../usage/my-insights'
import { GOV_FINOPS_NAMED_PEOPLE } from '../../../utils/governance-settings'
import { resolveClosedWindowGates, resolveRollupCoverage } from '../../../usage/rollup-gate'
import { withLiveCopy } from '../../../usage/me-live-copy'
import { timePhase } from '../../../observability/request-timing'
import { raiseSortMemory } from '../../../db/sort-memory'



const ConsumptionQuery = WindowQuery.extend({
  lane: z.unknown().optional(),
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DATE_REGEX).optional(),
  to: z.string().regex(DATE_REGEX).optional(),
})

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const parsed = await getValidated(event, ConsumptionQuery)
  const window = parsed.window
  const lane = parseSpendLens(parsed.lane)

  return await withRequestRls(event, async (rtx) => {
    await raiseSortMemory(rtx)
    const tx = batchedReads(rtx)
    const clock = requestClock(event)
    const now = new Date(clock.now)
    const resolved = resolveReportWindow(
      { month: parsed.month, from: parsed.from, to: parsed.to },
      { now },
    )
    const nowIso = now.toISOString()
    const clampedEnd =
      resolved.endIso <= nowIso ? resolved.endIso : resolved.startIso >= nowIso ? resolved.startIso : nowIso
    const spendWindow = { startIso: resolved.startIso, endIso: clampedEnd }
    const teammateId = session.teammateId

    const today = nowIso.slice(0, 10)
    const dayTo = resolved.to <= today ? resolved.to : today
    const currentMonthKey = monthKeyUtc(now)
    const isCurrentMonth = resolved.isMonth && resolved.monthStr === currentMonthKey
    const daysInMonth = resolved.monthRange ? daysInMonthUtc(resolved.monthRange.monthStartUtc) : null
    const daysElapsed = resolved.isMonth ? (isCurrentMonth ? now.getUTCDate() : daysInMonth) : null
    const quotaBasis: 'window-month' | 'not-current-month' | 'custom-range' = !resolved.isMonth
      ? 'custom-range'
      : isCurrentMonth
        ? 'window-month'
        : 'not-current-month'

    // why(invariant): the insights read the 28 days before the request's own now, not SQL now(), so one clock windows the whole page.
    const insightWindow = insightWindowFor(clock)
    const rollupCoverageP = resolveRollupCoverage(tx, nowIso, teammateId)
    // why(invariant): the chart reads its own rolling window, so it takes its own gate, and the settled days it shows come from the rollup like every other leg.
    const gateWindows = [{ startIso: monthStartIso(now), endIso: nowIso }, spendWindow, chartWindow(clock, window)]
    const gatesP = (async () =>
      // why(perf): the gated readers below share one copy of the person's live rows instead of each re-reading them through the view (issue 814)
      withLiveCopy(
        tx,
        teammateId,
        await resolveClosedWindowGates(tx, await rollupCoverageP, gateWindows, nowIso, teammateId, ['mtd', 'page', 'chart']),
        gateWindows,
      ))()
    const mtdGateP = (async () => (await gatesP)[0] ?? null)()
    const rollupGateP = (async () => (await gatesP)[1] ?? null)()
    const chartGateP = (async () => (await gatesP)[2] ?? null)()

    const usageP = timePhase('u-usage', () => getMyUsage(tx, teammateId, now, mtdGateP, spendWindow))

    const wave1P = timePhase('u-wave1', () => Promise.all([
      timePhase('u-chart', async () => meChart(tx, teammateId, await chartGateP, clock, window)),
      // why(provider): the token-type pivot and the indicative share are facts about telemetry rows alone, which the spend layer holds no counterpart for; no money total on the page reads from here.
      fetchWindowTotals(tx, 'teammate', teammateId, window),
      fetchInsightCellsFromWindow(tx, teammateId, insightWindow),
      fetchSignalCells(tx, teammateId, insightWindow),
      fetchCatalog(tx),
      fetchRateLines(tx, { teammateId }),
      ackAndTrialRows(tx, teammateId, clock),
      // why(perf): the FinOps switch rides the freshness read, so telling the person who can see their insights costs no extra statement.
      tx.execute<{ minutes: string | null; finops_named: boolean | null }>(sql`
        SELECT FLOOR(EXTRACT(EPOCH FROM (now() - MAX(refresh_at))) / 60)::text AS minutes,
               (SELECT gs.value_numeric = 1 FROM governance_setting gs
                 WHERE gs.key = ${GOV_FINOPS_NAMED_PEOPLE} AND gs.scope_type = 'platform') AS finops_named
        FROM attribution_aggregate
        WHERE scope_type = 'teammate' AND scope_id = ${teammateId}::uuid
      `),
      getMyProviderTruthMtd(tx, teammateId, now),
      getMyProviderFeedFreshness(tx, teammateId),
      reportCoverageMeta(tx),
    ]))

    const residencyP = timePhase('u-residency', () => contextWindowResidency(tx, teammateId, { from: resolved.from, to: dayTo }))
    const econP = timePhase('u-econ', async () => sessionEconomics(tx, teammateId, spendWindow, await rollupGateP))
    const copilotP = timePhase('u-copilot', async () => copilotEngagement(tx, teammateId, spendWindow, await rollupGateP))
    const currentDailyP = timePhase('u-daily', async () => teammateWindowDaily(tx, teammateId, spendWindow, await rollupGateP))
    const windowProjectsP = timePhase('u-projects', async () => teammateWindowProjects(tx, teammateId, spendWindow, await rollupGateP))
    const modelMixP = timePhase('u-models', async () => meModelMix(tx, teammateId, spendWindow, await rollupGateP, clock))
    const claudeWinP = timePhase('u-claude', async () => teammateClaudeWindow(
      tx,
      teammateId,
      spendWindow,
      { from: resolved.from, to: dayTo },
      await rollupGateP,
    ))

    const windowNoProjectP = timePhase('u-unallocated', async () =>
      getUnallocatedSummary(tx, teammateId, resolved.startIso, Number((await baseAllowanceUsd(tx)).toFixed(2)), clampedEnd, await rollupGateP),
    )
    const totalsBasisP = timePhase('u-totals-basis', () => projectTotalsBasis(tx, nowIso, spendWindow, { pastHorizon: true }))

    const projectsP = (async () => {
      const [windowProjects, totalsBasis] = await Promise.all([windowProjectsP, totalsBasisP])
      const projectIds = windowProjects.filter((p) => !p.assignedOnly).map((p) => p.projectId)
      // why(invariant): the budget is the chosen period's, its UTC months added up, so a past month reads that month's budget.
      const allocationsP = fetchProjectAllocations(tx, projectIds, { startIso: resolved.startIso, endIso: resolved.endIso })
      const [allocations, projectTotals, totalsFresh, budgetedByDay] = await Promise.all([
        allocationsP,
        timePhase('u-project-totals', async () => completeProjectSpend(tx, spendWindow, {
          projectIds,
          rollup: totalsBasis,
          ownLive: { teammateId, gate: await rollupGateP },
        })),
        totalsBasis
          ? timePhase('u-totals-fresh', () => projectTotalsFreshness(tx, projectIds, spendWindow))
          : Promise.resolve(new Map<string, ProjectAssignedFreshness>()),
        timePhase('u-budgeted', async () => {
          const allocs = await allocationsP
          const budgetedIds = projectIds.filter((id) => (allocs.get(id) ?? 0) > 0)
          return teammateWindowDailyForProjects(tx, teammateId, spendWindow, budgetedIds, await rollupGateP)
        }),
      ])
      return { windowProjects, projectIds, allocations, projectTotals, totalsFresh, budgetedByDay }
    })()

    const previousP = (async () => {
      const currentDaily = await currentDailyP
      const canMoM =
        resolved.isMonth &&
        resolved.monthRange != null &&
        (daysElapsed ?? 0) >= DELTA_MIN_ELAPSED_DAYS &&
        currentDaily.frontierDay != null
      if (!canMoM) return null
      const prevWindow = momPaceWindow(
        resolved.monthRange!,
        new Date(`${currentDaily.frontierDay}T00:00:00.000Z`),
      )
      const [prevGate] = await resolveClosedWindowGates(
        tx,
        await rollupCoverageP,
        [prevWindow],
        nowIso,
        teammateId,
        ['prev'],
      )
      const [prevDaily, prevProjects] = await timePhase('u-previous', () =>
        Promise.all([
          teammateWindowDaily(tx, teammateId, prevWindow, prevGate),
          teammateWindowProjects(tx, teammateId, prevWindow, prevGate),
        ]),
      )
      const prevAllocations = await fetchProjectAllocations(
        tx,
        prevProjects.filter((p) => !p.assignedOnly).map((p) => p.projectId),
        prevWindow,
      )
      const prevBudgetedUsd = prevProjects
        .filter((p) => (prevAllocations.get(p.projectId) ?? 0) > 0)
        .reduce((a, p) => a + p.mineUsd, 0)
      return {
        prevWindow,
        previousDaily: prevDaily,
        prevSettledSource: (prevGate ? 'rollup' : 'view') as 'rollup' | 'view',
        prevBudgetedUsd,
      }
    })()

    const chargeableP = (async () => {
      if (lane !== 'chargeback') return undefined
      const [cur, prevTotalUsd] = await Promise.all([
        teammateWindowChargeable(tx, teammateId, { from: resolved.from, to: dayTo }),
        (async (): Promise<number | null> => {
          const prev = await previousP
          if (!prev) return null
          const prevBounds = {
            from: prev.prevWindow.startIso.slice(0, 10),
            to: new Date(Date.parse(prev.prevWindow.endIso) - 86_400_000).toISOString().slice(0, 10),
          }
          return (await teammateWindowChargeable(tx, teammateId, prevBounds)).totalUsd
        })(),
      ])
      return {
        totalUsd: cur.totalUsd,
        byDay: new Map(cur.days.map((d) => [d.day, d.usd])),
        prevTotalUsd,
      }
    })()

    const lensP = (async () => {
      const [usage, wave1, mtdGate] = await Promise.all([usageP, wave1P, mtdGateP])
      const providerTruthMtd = wave1[8]
      const totalAttributedUsd = (
        Number(usage.total_cost_usd) + Number(usage.unallocated.total_cost_usd)
      ).toFixed(2)
      const claudeQuota = await myClaudeQuotaSpendIfPreview(tx, teammateId, { startIso: monthStartIso(now), endIso: nowIso }, mtdGate)
      return Promise.all([
        buildMeHeadline(tx, {
          teammateId,
          lane,
          attributedUsageUsd: totalAttributedUsd,
          ...(claudeQuota ? { quotaUsageUsd: claudeQuota.usd, quotaAssignedUsd: claudeQuota.assignedUsd } : {}),
          baseAllowanceUsd: usage.base_allowance_usd,
          allocationUsd: usage.total_allocation_usd,
          quotaIsGuide: usage.quota_is_guide,
          quotaUsd: usage.total_quota_usd,
          assignedUsageUsd: usage.assigned_cost_usd,
          now,
        }),
        buildMeLensDisclosure(tx, {
          teammateId,
          attributedUsageUsd: totalAttributedUsd,
          providerReportedUsd: providerTruthMtd,
          now,
          gate: mtdGate,
        }),
      ])
    })()

    const attributionStallP = attributionStall(batchedReads(getDb()), { now }).catch((err) => {
      consola.error('[me/usage] attribution-stall leg failed', err instanceof Error ? err.name : '')
      return null
    })

    const [
      usage,
      [chart, totals, insightCells, signalCells, catalog, rateLines, acks, aggFresh, providerTruthMtd, providerFeedMinutes, coverage],
      [mtdGate, rollupGate],
      currentDaily,
      residency,
      econ,
      modelMix,
      copilot,
      claudeWin,
      windowNoProjectResult,
      { windowProjects, allocations, projectTotals, totalsFresh, budgetedByDay },
      previous,
      chargeable,
      [headline, disclosure],
      attributionStallLeg,
    ] = await Promise.all([
      usageP,
      wave1P,
      Promise.all([mtdGateP, rollupGateP]),
      currentDailyP,
      residencyP,
      econP,
      modelMixP,
      copilotP,
      claudeWinP,
      windowNoProjectP,
      projectsP,
      previousP,
      chargeableP,
      lensP,
      attributionStallP,
    ])
    const windowNoProject = windowNoProjectResult.unallocated

    const assignedUsd = windowProjects.filter((p) => p.assignedOnly).reduce((a, p) => a + p.mineUsd, 0)
    const budgetedIds = new Set(windowProjects
      .filter((p) => !p.assignedOnly && (allocations.get(p.projectId) ?? 0) > 0)
      .map((p) => p.projectId))
    const budgetedUsd = windowProjects
      .filter((p) => budgetedIds.has(p.projectId))
      .reduce((a, p) => a + p.mineUsd, 0)
    const taggedUsd = windowProjects.reduce((a, p) => a + p.mineUsd, 0)
    const noBudgetUsd = taggedUsd - budgetedUsd - assignedUsd
    const untaggedUsd = Math.max(0, currentDaily.totalUsd - taggedUsd)
    const wireFresh = (f: ProjectAssignedFreshness) => ({ state: f.state, as_of: f.asOf })
    const pageTotalsFresh = pageTotalsFreshness(totalsFresh.values())

    const previousDaily: TeammateWindowDaily | null = previous?.previousDaily ?? null
    const prevSettledSource: 'rollup' | 'view' | null = previous?.prevSettledSource ?? null
    const prevBudgetedUsd: number | null = previous?.prevBudgetedUsd ?? null

    const heroWindow: MeHeroWindowWire = {
      from: resolved.from,
      to: resolved.to,
      is_month: resolved.isMonth,
      month: resolved.monthStr,
      days_elapsed: daysElapsed,
      days_in_month: daysInMonth,
      spark_partial: dayTo >= today,
    }
    const heroTiles = buildMeHeroTiles({
      lane,
      window: heroWindow,
      current: currentDaily,
      previous: previousDaily,
      budgetedUsd,
      noBudgetUsd,
      untaggedUsd,
      assignedUsd,
      prevBudgetedUsd,
      sparkAxis: dayAxis(resolved.from, dayTo),
      budgetedByDay,
      chargeable,
      quotaBasis,
    })

    const { insights, trials } = await composeInsights(tx, teammateId, clock, {
      cells: insightCells, signals: signalCells, catalog, lines: rateLines, rows: acks, window: insightWindow,
    })
    const finopsSeesInsights = [...aggFresh][0]?.finops_named === true

    const aggMinutesRaw = [...aggFresh][0]?.minutes
    const aggregateMinutes = aggMinutesRaw == null ? null : Number(aggMinutesRaw)
    const freshnessLegs = [usage.freshness_minutes_ago, aggregateMinutes, providerFeedMinutes]
      .filter((m): m is number => m != null)
    const worstMinutes = freshnessLegs.length ? Math.max(...freshnessLegs) : null

    const toolSessions = econ.byTool
    const claudeSessions = toolSessions.filter((t) => t.tool.startsWith('claude')).reduce((a, t) => a + t.sessions, 0)
    const codexRow = toolSessions.find((t) => t.tool === 'codex')
    const codexLeg = codexRow ? { sessions: codexRow.sessions, active_days: codexRow.activeDays } : null

    return {
      ...(usage.codex ? { codex: usage.codex } : {}),
      ...(usage.codex_provider ? { codex_provider: usage.codex_provider } : {}),
      headline,
      disclosure,
      month: {
        spend_usd: usage.total_cost_usd,
        tokens: usage.total_tokens,
        quota_usd: usage.total_quota_usd,
        base_allowance_usd: usage.base_allowance_usd,
        allocation_usd: usage.total_allocation_usd,
        quota_is_guide: usage.quota_is_guide,
        run_rate: runRate(Number(usage.total_cost_usd), now),
      },
      window_days: window,
      series: chart.series,
      series_by_model: chart.seriesByModel,
      mix: {
        by_model: chart.byModel,
        by_token_type: totals.by_token_type,
        buckets: usage.buckets,
        tagged_spend: usage.tagged_spend,
        unallocated: usage.unallocated,
      },
      fidelity: {
        window_cost_usd: chart.windowUsd,
        advisory_cost_usd: totals.advisory_cost_usd.toFixed(2),
      },
      insights,
      trials,
      finops_sees_insights: finopsSeesInsights,
      freshness_minutes_ago: usage.freshness_minutes_ago,
      aggregate_refreshed_minutes_ago: aggregateMinutes,
      hero_tiles: { window: heroWindow, tiles: heroTiles },
      context_residency: residency,
      session_economics: { sessions: econ.sessions, medianUsd: econ.medianUsd, p90Usd: econ.p90Usd, topShare: econ.topShare, arm: econ.arm },
      model_mix: modelMix,
      where_it_went: {
        total_usd: currentDaily.totalUsd.toFixed(2),
        untagged_usd: untaggedUsd.toFixed(2),
        totals_freshness: pageTotalsFresh ? wireFresh(pageTotalsFresh) : null,
        no_project: {
          worklist_usd: windowNoProject.untagged_cost_usd,
          activity_tagged_usd: windowNoProject.tagged_cost_usd,
          dismissed_usd: windowNoProject.dismissed_cost_usd,
          untaggable_usd: windowNoProject.untaggable_cost_usd,
          ...(windowNoProject.frozen_cost_usd ? { frozen_usd: windowNoProject.frozen_cost_usd } : {}),
        },
        rows: windowProjects.map((p) => {
          if (p.assignedOnly) {
            return {
              project_id: p.projectId,
              code: p.code,
              display_name: p.displayName,
              mine_usd: p.mineUsd.toFixed(2),
              is_member: false,
              assigned: true as const,
            }
          }
          const alloc = allocations.get(p.projectId)
          return {
            project_id: p.projectId,
            code: p.code,
            display_name: p.displayName,
            mine_usd: p.mineUsd.toFixed(2),
            project_total_usd: projectTotalUsd(projectTotals.get(p.projectId)).toFixed(2),
            ...(projectTotals.get(p.projectId)?.unpricedLeftOut ? { project_total_lower_bound: true as const } : {}),
            ...(() => {
              const f = totalsFresh.get(p.projectId)
              return f && f.state !== 'current' ? { totals_freshness: wireFresh(f) } : {}
            })(),
            is_member: p.isMember,
            ...(resolved.isMonth
              ? { allocation_usd: alloc != null && alloc > 0 ? alloc.toFixed(2) : null }
              : {}),
          }
        }),
      },
      engagement: {
        claude:
          claudeSessions > 0 || claudeWin.surfaces.length > 0 || (claudeWin.webSearches ?? 0) > 0 || claudeWin.webSearchesNote !== null
            ? {
                sessions: claudeSessions,
                active_days: claudeWin.activeDays,
                web_searches: claudeWin.webSearches,
                web_searches_note: claudeWin.webSearchesNote,
                surfaces: claudeWin.surfaces.map((s) => ({ tool: s.tool, usd: s.usd.toFixed(2) })),
              }
            : null,
        copilot,
        ...(codexLeg ? { codex: codexLeg } : {}),
      },
      provider_truth: {
        month: usage.month_to_date,
        mtd_usd: providerTruthMtd,
        run_rate: runRate(Number(providerTruthMtd), now),
      },
      page_freshness: {
        telemetry_minutes_ago: usage.freshness_minutes_ago,
        aggregate_minutes_ago: aggregateMinutes,
        provider_feed_minutes_ago: providerFeedMinutes,
        worst_minutes_ago: worstMinutes,
        settled_source: {
          page: rollupGate ? ('rollup' as const) : ('view' as const),
          month_to_date: mtdGate ? ('rollup' as const) : ('view' as const),
          previous_period: prevSettledSource,
        },
      },
      attribution_stall: attributionStallLeg,
      providerStates: providerStatesForWindow(
        { monthStr: resolved.monthStr, endIso: resolved.endIso },
        now,
      ),
      coverage,
    }
  },
  { isolationLevel: 'repeatable read' })
})
