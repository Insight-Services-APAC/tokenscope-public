import { sql } from 'drizzle-orm'
import { consola } from 'consola'
import { defineEventHandler } from 'h3'
import { requireAuth } from '../../../utils/auth'
import { getDb } from '../../../db'
import { withRequestRls } from '../../../db/request-rls'
import { batchedReads } from '../../../db/batched-reads'
import { attributionStall } from '../../../usage/attribution-stall'
import { getMyUsage, getMyProviderTruthMtd } from '../../../utils/me-queries'
import { buildMeHeadline, buildMeLensDisclosure } from '../../../utils/me-lens'
import { myClaudeQuotaSpendIfPreview } from '../../../usage/me-tool-spend'
import { requestClock } from '../../../utils/request-clock'
import { resolveRollupGate } from '../../../usage/rollup-gate'
import { withLiveCopy } from '../../../usage/me-live-copy'
import { monthStartIso } from '../../../utils/period'
import { timePhase } from '../../../observability/request-timing'

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const lane = 'usage' as const

  return withRequestRls(event, async (rtx) => {
    const tx = batchedReads(rtx)
    const now = new Date(requestClock(event).now)
    const nowIso = now.toISOString()
    const mtdWindow = { startIso: monthStartIso(now), endIso: nowIso }
    const mtdGateP = (async () => {
      const gate = await timePhase('home-gate', () => resolveRollupGate(tx, mtdWindow, nowIso, session.teammateId))
      // why(perf): Home's gated readers share one copy of the person's live rows, as My usage's do, instead of each re-reading them through the view
      const [withCopy] = await withLiveCopy(tx, session.teammateId, [gate], [mtdWindow])
      return withCopy ?? null
    })()
    const usageP = timePhase('home-usage', () => getMyUsage(tx, session.teammateId, now, mtdGateP))
    const providerReportedP = timePhase('home-provider', () => getMyProviderTruthMtd(tx, session.teammateId, now))
    const lensP = (async () => {
      const [usage, providerReported, mtdGate] = await Promise.all([usageP, providerReportedP, mtdGateP])
      const claudeQuota = await timePhase('home-claude-mtd', () =>
        myClaudeQuotaSpendIfPreview(tx, session.teammateId, { startIso: monthStartIso(now), endIso: nowIso }, mtdGate),
      )
      return Promise.all([
        timePhase('home-headline', () => buildMeHeadline(tx, {
          teammateId: session.teammateId,
          lane,
          attributedUsageUsd: usage.total_cost_usd,
          ...(claudeQuota ? { quotaUsageUsd: claudeQuota.usd, quotaAssignedUsd: claudeQuota.assignedUsd } : {}),
          baseAllowanceUsd: usage.base_allowance_usd,
          allocationUsd: usage.total_allocation_usd,
          quotaIsGuide: usage.quota_is_guide,
          quotaUsd: usage.total_quota_usd,
          assignedUsageUsd: usage.assigned_cost_usd,
          now,
        })),
        timePhase('home-disclosure', () => buildMeLensDisclosure(tx, {
          teammateId: session.teammateId,
          attributedUsageUsd: (
            Number(usage.total_cost_usd) + Number(usage.unallocated.total_cost_usd)
          ).toFixed(2),
          providerReportedUsd: providerReported,
          now,
          gate: mtdGate,
        })),
      ])
    })()
    const emittedP = timePhase('home-emitted', () => tx.execute<{ ever: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1 FROM attribution_record WHERE teammate_id = ${session.teammateId}::uuid
      ) AS ever
    `))

    const attributionStallP = timePhase('home-stall', () => attributionStall(batchedReads(getDb()), { now })).catch((err) => {
      consola.error('[me/home] attribution-stall leg failed', err instanceof Error ? err.name : '')
      return null
    })

    const [usage, [headline, disclosure], emitted, attributionStallLeg] = await Promise.all([
      usageP,
      lensP,
      emittedP,
      attributionStallP,
    ])
    const hasEverEmitted = [...emitted][0]?.ever === true

    return {
      ...usage,
      freshness_minutes_ago: hasEverEmitted ? usage.freshness_minutes_ago : null,
      has_ever_emitted: hasEverEmitted,
      headline,
      disclosure,
      attribution_stall: attributionStallLeg,
    }
  },
  { isolationLevel: 'repeatable read' })
})
