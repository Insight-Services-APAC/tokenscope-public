import { consola } from 'consola'
import { defineEventHandler } from 'h3'
import { requireAuth } from '../../../utils/auth'
import { getDb } from '../../../db'
import { withRequestRls } from '../../../db/request-rls'
import { batchedReads } from '../../../db/batched-reads'
import { attributionStall } from '../../../usage/attribution-stall'
import { readMyUsage } from '../../../utils/me-queries'
import { getMyProviderMonth, usedCopilotLately } from '../../../usage/spend'
import { buildMeHeadline, buildMeLensDisclosure } from '../../../utils/me-lens'
import { allowanceAskForUsage } from '../../../usage/allowance-ask'
import { requestClock } from '../../../utils/request-clock'
import { reportCoverageMeta } from '../../../reports/coverage-meta'
import { resolveRollupGate } from '../../../usage/rollup-gate'
import { withLiveCopy } from '../../../usage/me-live-copy'
import { monthStartIso } from '../../../utils/period'
import { codexLowerBoundUsd } from '../../../../shared/usage/openai-surface'
import { timePhase } from '../../../observability/request-timing'
import { buildRealCost } from '../../../utils/real-cost'
import { myProjectParts } from '../../../usage/my-project-parts'
import type { RealCostSummary } from '../../../../shared/schemas/my-month'

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const lane = 'usage' as const

  return withRequestRls(event, async (rtx) => {
    const tx = batchedReads(rtx)
    const clock = requestClock(event)
    const now = new Date(clock.now)
    const nowIso = now.toISOString()
    const mtdWindow = { startIso: monthStartIso(now), endIso: nowIso }
    const mtdGateP = (async () => {
      const gate = await timePhase('home-gate', () => resolveRollupGate(tx, mtdWindow, nowIso, session.teammateId))
      // why(perf): Home's gated readers share one copy of the person's live rows, as My usage's do, instead of each re-reading them through the view
      const [withCopy] = await withLiveCopy(tx, session.teammateId, [gate], [mtdWindow])
      return withCopy ?? null
    })()
    const readP = timePhase('home-usage', () => readMyUsage(tx, session.teammateId, now, mtdGateP, undefined, false))
    const usageP = readP.then((r) => r.usage)
    const allowanceAskP = readP.then((r) => allowanceAskForUsage(tx, session.teammateId, r))
    const providerMonthP = timePhase('home-provider', () => getMyProviderMonth(tx, session.teammateId, now))
    const lensP = (async () => {
      const [usage, { usd: providerReported }, mtdGate] = await Promise.all([usageP, providerMonthP, mtdGateP])
      const allUsageUsd = (Number(usage.total_cost_usd) + Number(usage.unallocated.total_cost_usd)).toFixed(2)
      return Promise.all([
        timePhase('home-headline', () => buildMeHeadline(tx, {
          teammateId: session.teammateId,
          lane,
          attributedUsageUsd: allUsageUsd,
          baseAllowanceUsd: usage.base_allowance_usd,
          allocationUsd: usage.total_allocation_usd,
          quotaIsGuide: usage.quota_is_guide,
          quotaUsd: usage.total_quota_usd,
          assignedUsageUsd: usage.assigned_cost_usd,
          now,
        })),
        timePhase('home-disclosure', () => buildMeLensDisclosure(tx, {
          teammateId: session.teammateId,
          attributedUsageUsd: allUsageUsd,
          providerReportedUsd: providerReported,
          now,
          gate: mtdGate,
        })),
      ])
    })()
    const realCostP = (async (): Promise<RealCostSummary> => {
      const { usedByTool, unpricedTools } = await readP
      const { differs, total_usd, at_least } = await timePhase('home-real-cost', () =>
        buildRealCost(tx, { teammateId: session.teammateId, clock, month: clock.today.slice(0, 7), usedByTool, unpricedTools }))
      return { differs, total_usd, at_least }
    })()
    const projectsP = readP.then((r) => timePhase('home-projects', () => myProjectParts(tx, session.teammateId, clock.now, r.usage.buckets)))
    const coverageP = timePhase('home-coverage', () => reportCoverageMeta(tx))
    const attributionStallP = timePhase('home-stall', () => attributionStall(batchedReads(getDb()), { now })).catch((err) => {
      consola.error('[me/home] attribution-stall leg failed', err instanceof Error ? err.name : '')
      return { readFailed: true as const }
    })

    const [{ usage, everEmitted: hasEverEmitted, toolsThisMonth, usedUsd }, allowanceAsk, [headline, disclosure], attributionStallLeg, coverage, { lateFeeds, githubLastDay }] = await Promise.all([
      readP,
      allowanceAskP,
      lensP,
      attributionStallP,
      coverageP,
      providerMonthP,
    ])
    const [realCost, projects] = await Promise.all([realCostP, projectsP])

    // why(invariant): only what Home or My usage reads is sent; the rest of the summary is for the headline here, and for the assistant's my_usage.
    const { tagged_spend, surfaces, note, total_tokens, total_allocation_usd, base_allowance_usd, total_quota_usd, ...sent } = usage
    void [tagged_spend, surfaces, note, total_tokens, total_allocation_usd, base_allowance_usd, total_quota_usd]

    return {
      ...sent,
      total_floor_usd: codexLowerBoundUsd(usedUsd).toFixed(2),
      freshness_minutes_ago: hasEverEmitted ? usage.freshness_minutes_ago : null,
      has_ever_emitted: hasEverEmitted,
      headline,
      allowance_ask: allowanceAsk,
      disclosure,
      attribution_stall: attributionStallLeg,
      ...(lateFeeds.length ? { late_feeds: lateFeeds } : {}),
      coverage,
      own_copilot_usage: usedCopilotLately(toolsThisMonth, githubLastDay, now),
      real_cost: realCost,
      projects,
    }
  },
  { isolationLevel: 'repeatable read' })
})
