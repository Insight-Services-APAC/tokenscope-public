import { consola } from 'consola'
import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { WindowQuery } from '../../../../shared/schemas/usage'
import { parseSpendLens } from '../../../../shared/usage/lens'
import { figuresIncomplete } from '../../../../shared/usage/needs-you'
import { codexLowerBoundUsd } from '../../../../shared/usage/openai-surface'
import { requireAuth } from '../../../auth/rbac'
import { getValidated } from '../../../utils/validated-body'
import { getDb } from '../../../db'
import { withRequestRls } from '../../../db/request-rls'
import { batchedReads } from '../../../db/batched-reads'
import { baseAllowanceUsd } from '../../../utils/base-allowance'
import { attributionStall } from '../../../usage/attribution-stall'
import { readMyUsage, getUnallocatedSummary } from '../../../utils/me-queries'
import { buildMeHeadline, buildMeLensDisclosure } from '../../../utils/me-lens'
import { allowanceAskForUsage } from '../../../usage/allowance-ask'
import {
  fetchInsightCellsFromWindow,
  fetchProjectAllocations,
  fetchWindowTotals,
} from '../../../usage/consumption'
import { chartWindow, meUsageSpend } from '../../../usage/me-usage-spend'
import { archivedThroughOnce, centsUsd, getMyProviderFeedFreshness, getMyProviderTruthMtd, partCents, sumCents, usedCopilotLately } from '../../../usage/spend'
import { runRate } from '../../../usage/projections'
import { fetchCatalog, fetchRateLines, fetchSignalCells } from '../../../usage/insights'
import { providerStatesForWindow } from '../../../reports/settling'
import { reportCoverageMeta } from '../../../reports/coverage-meta'
import { daysInMonthUtc, monthKeyUtc, monthStartIso, MONTH_REGEX } from '../../../utils/period'
import { DATE_REGEX, momPaceWindow, resolveReportWindow } from '../../../reporting/params'
import { copilotReportedSql } from '../../../usage/copilot-engagement'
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
  teammateWindowChargeable,
  teammateWindowDaily,
  teammateWindowDailyForProjects,
  teammateWindowProjects,
  type MeHeroWindowWire,
  type TeammateWindowDaily,
} from '../../../usage/me-usage-window'
import { requestClock } from '../../../utils/request-clock'
import { ackAndTrialRows, composeInsights, insightWindow as insightWindowFor } from '../../../usage/my-insights'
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
    const archivedThrough = archivedThroughOnce(tx)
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

    const readP = timePhase('u-usage', () => readMyUsage(tx, teammateId, now, mtdGateP, spendWindow))
    const usageP = readP.then((r) => r.usage)
    const allowanceAskP = readP.then((r) => allowanceAskForUsage(tx, teammateId, r))

    const wave1P = timePhase('u-wave1', () => Promise.all([
      // why(provider): the token-type pivot and the indicative share are facts about telemetry rows alone, which the spend layer holds no counterpart for; no money total on the page reads from here.
      fetchWindowTotals(tx, 'teammate', teammateId, window, { disownedUpTo: clock }),
      fetchInsightCellsFromWindow(tx, teammateId, insightWindow),
      fetchSignalCells(tx, teammateId, insightWindow),
      fetchCatalog(tx),
      fetchRateLines(tx, { teammateId }),
      ackAndTrialRows(tx, teammateId, clock),
      // why(perf): whether GitHub reported any Copilot day rides the freshness read: the closed Copilot row needs only that, and its detail is read when the row opens.
      tx.execute<{ minutes: string | null; copilot_reported: boolean }>(sql`
        SELECT FLOOR(EXTRACT(EPOCH FROM (now() - MAX(refresh_at))) / 60)::text AS minutes,
               ${copilotReportedSql(teammateId, spendWindow)} AS copilot_reported
        FROM attribution_aggregate
        WHERE scope_type = 'teammate' AND scope_id = ${teammateId}::uuid
      `),
      getMyProviderTruthMtd(tx, teammateId, now),
      getMyProviderFeedFreshness(tx, teammateId, now),
      reportCoverageMeta(tx),
    ]))

    // why(perf): one read gives the window's daily total, its model mix, every tool's amount and the chart; what an opened tool row shows is its own request (me/usage/tool).
    const spendP = timePhase('u-spend', async () => {
      const gates = await gatesP
      return meUsageSpend(
        tx,
        teammateId,
        { window: spendWindow, gate: gates[1] ?? null },
        { window: chartWindow(clock, window), gate: gates[2] ?? null },
        clock,
        archivedThrough,
      )
    })
    const currentDailyP = (async () => (await spendP).daily)()
    const windowProjectsP = timePhase('u-projects', async () => teammateWindowProjects(tx, teammateId, spendWindow, await rollupGateP))
    // why(perf): for the month to date the summary already holds these figures, over the same window and gate; only another period reads them again.
    const windowNoProjectP = timePhase('u-unallocated', async () =>
      spendWindow.startIso === monthStartIso(now) && spendWindow.endIso === nowIso
        ? { cut: (await readP).cutNoProject }
        : getUnallocatedSummary(tx, teammateId, resolved.startIso, Number((await baseAllowanceUsd(tx)).toFixed(2)), clampedEnd, await rollupGateP),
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
      const [cur, prev] = await Promise.all([
        teammateWindowChargeable(tx, teammateId, { from: resolved.from, to: dayTo }),
        (async () => {
          const prev = await previousP
          if (!prev) return null
          const prevBounds = {
            from: prev.prevWindow.startIso.slice(0, 10),
            to: new Date(Date.parse(prev.prevWindow.endIso) - 86_400_000).toISOString().slice(0, 10),
          }
          return (await teammateWindowChargeable(tx, teammateId, prevBounds)).total
        })(),
      ])
      return {
        total: cur.total,
        byDay: new Map(cur.days.map((d) => [d.day, d.usd])),
        prev,
      }
    })()

    const lensP = (async () => {
      const [usage, wave1, mtdGate] = await Promise.all([usageP, wave1P, mtdGateP])
      const providerTruthMtd = wave1[7]
      const totalAttributedUsd = (
        Number(usage.total_cost_usd) + Number(usage.unallocated.total_cost_usd)
      ).toFixed(2)
      return Promise.all([
        buildMeHeadline(tx, {
          teammateId,
          lane,
          attributedUsageUsd: totalAttributedUsd,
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
      return { readFailed: true as const }
    })

    const [
      { usage, toolsThisMonth, usedUsd, assignedUsd: monthAssignedUsd },
      allowanceAsk,
      [totals, insightCells, signalCells, catalog, rateLines, acks, aggFresh, providerTruthMtd, { minutes: providerFeedMinutes, lateFeeds, githubLastDay }, coverage],
      [mtdGate, rollupGate],
      { byTool, modelMix, chart, daily: currentDaily },
      windowNoProjectResult,
      { windowProjects, allocations, projectTotals, totalsFresh, budgetedByDay },
      previous,
      chargeable,
      [headline, disclosure],
      attributionStallLeg,
    ] = await Promise.all([
      readP,
      allowanceAskP,
      wave1P,
      Promise.all([mtdGateP, rollupGateP]),
      spendP,
      windowNoProjectP,
      projectsP,
      previousP,
      chargeableP,
      lensP,
      attributionStallP,
    ])
    const allUsageUsd = Number(usage.total_cost_usd) + Number(usage.unallocated.total_cost_usd)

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
    // why(invariant): with no project in the window, all of its usage is on none, so any tool with usage that has no price marks it.
    const untaggedUnpriced = windowProjects.length > 0
      ? windowProjects[0]!.noProjectUnpriced
      : byTool.tools.some((t) => t.at_least_usd !== undefined) || (dayTo >= today && figuresIncomplete({ codex: usage.codex, codex_provider: usage.codex_provider }))
    const floor = untaggedUnpriced || windowProjects.some((p) => p.unpriced) || byTool.tools.some((t) => t.at_least_usd !== undefined)
    const whereCents = partCents(
      [...windowProjects.map((p) => ({ key: p.code, usd: p.mineUsd })), { key: '', usd: untaggedUsd }],
      (p) => p.key, currentDaily.totalUsd, floor,
    ).map((p) => p.cents)
    const { unallocated: windowNoProject } = windowNoProjectResult.cut(whereCents.at(-1)!, floor)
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

    const aggMinutesRaw = [...aggFresh][0]?.minutes
    const aggregateMinutes = aggMinutesRaw == null ? null : Number(aggMinutesRaw)
    const freshnessLegs = [usage.freshness_minutes_ago, aggregateMinutes, providerFeedMinutes]
      .filter((m): m is number => m != null)
    const worstMinutes = freshnessLegs.length ? Math.max(...freshnessLegs) : null

    return {
      ...(usage.codex ? { codex: usage.codex } : {}),
      ...(usage.codex_provider ? { codex_provider: usage.codex_provider } : {}),
      headline,
      allowance_ask: allowanceAsk,
      disclosure,
      month: {
        spend_usd: usage.total_cost_usd,
        tokens: usage.total_tokens,
        quota_usd: usage.total_quota_usd,
        base_allowance_usd: usage.base_allowance_usd,
        allocation_usd: usage.total_allocation_usd,
        // why(invariant): the current month's usage on every tool that the quota measures, in either lens; the quota pace tile in the headline is the same subtraction.
        quota_used_usd: Math.max(0, figuresIncomplete(usage) ? codexLowerBoundUsd(usedUsd - monthAssignedUsd) : allUsageUsd - Number(usage.assigned_cost_usd ?? 0)).toFixed(2),
        quota_assigned_usd: usage.assigned_cost_usd ?? '0.00',
        quota_is_guide: usage.quota_is_guide,
        run_rate: runRate(Number(usage.total_cost_usd), now),
      },
      window_days: window,
      series: chart.series,
      ...(chart.unpriced ? { series_incomplete: true as const } : {}),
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
      freshness_minutes_ago: usage.freshness_minutes_ago,
      aggregate_refreshed_minutes_ago: aggregateMinutes,
      hero_tiles: { window: heroWindow, tiles: heroTiles },
      model_mix: modelMix,
      by_tool: byTool,
      copilot_reported: [...aggFresh][0]?.copilot_reported === true,
      where_it_went: {
        total_usd: centsUsd(sumCents([currentDaily.totalUsd])),
        untagged_usd: centsUsd(whereCents.at(-1)!),
        ...(untaggedUnpriced ? { untagged_at_least_usd: codexLowerBoundUsd(untaggedUsd).toFixed(2) } : {}),
        totals_freshness: pageTotalsFresh ? wireFresh(pageTotalsFresh) : null,
        no_project: {
          worklist_usd: windowNoProject.untagged_cost_usd,
          activity_tagged_usd: windowNoProject.tagged_cost_usd,
          dismissed_usd: windowNoProject.dismissed_cost_usd,
          untaggable_usd: windowNoProject.untaggable_cost_usd,
          ...(windowNoProject.frozen_cost_usd ? { frozen_usd: windowNoProject.frozen_cost_usd } : {}),
        },
        rows: windowProjects.map((p, i) => {
          const mine = {
            mine_usd: centsUsd(whereCents[i]!),
            ...(p.unpriced ? { mine_at_least_usd: codexLowerBoundUsd(p.mineUsd).toFixed(2) } : {}),
          }
          if (p.assignedOnly) {
            return {
              project_id: p.projectId,
              code: p.code,
              display_name: p.displayName,
              ...mine,
              is_member: false,
              assigned: true as const,
            }
          }
          const alloc = allocations.get(p.projectId)
          return {
            project_id: p.projectId,
            code: p.code,
            display_name: p.displayName,
            ...mine,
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
      ...(lateFeeds.length ? { late_feeds: lateFeeds } : {}),
      providerStates: providerStatesForWindow(
        { monthStr: resolved.monthStr, endIso: resolved.endIso },
        now,
      ),
      coverage,
      own_copilot_usage: usedCopilotLately(toolsThisMonth, githubLastDay, now),
    }
  },
  { isolationLevel: 'repeatable read' })
})
