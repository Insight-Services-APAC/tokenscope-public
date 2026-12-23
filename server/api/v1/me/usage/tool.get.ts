import { defineEventHandler } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../auth/rbac'
import { batchedReads } from '../../../../db/batched-reads'
import { withRequestRls } from '../../../../db/request-rls'
import { raiseSortMemory } from '../../../../db/sort-memory'
import { DATE_REGEX, resolveReportWindow } from '../../../../reporting/params'
import { contextWindowResidency } from '../../../../usage/context-residency'
import { copilotEngagement } from '../../../../usage/copilot-engagement'
import { withLiveCopy } from '../../../../usage/me-live-copy'
import { meToolSpend } from '../../../../usage/me-usage-spend'
import { teammateClaudeWindow } from '../../../../usage/me-usage-window'
import { centsUsd, partCentsNear } from '../../../../usage/spend'
import { resolveRollupGate } from '../../../../usage/rollup-gate'
import { toolSessions } from '../../../../usage/session-economics'
import { MONTH_REGEX } from '../../../../utils/period'
import { requestClock } from '../../../../utils/request-clock'
import { getValidated } from '../../../../utils/validated-body'
import type { ToolDetail } from '../../../../../shared/usage/by-tool'
import { AI_TOOL_CLASSES } from '../../../../../shared/usage/me-ai-budget'
import { TOOL_DETAIL_KIND } from '../../../../../shared/usage/provider-capabilities'

const ToolQuery = z.object({
  tool: z.enum(AI_TOOL_CLASSES),
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DATE_REGEX).optional(),
  to: z.string().regex(DATE_REGEX).optional(),
})

export default defineEventHandler(async (event): Promise<ToolDetail> => {
  const session = await requireAuth(event)
  const q = await getValidated(event, ToolQuery)
  const clock = requestClock(event)
  // why(security): only the caller's own usage is read; the teammate id comes from the session, never from the request
  const { teammateId } = session

  return await withRequestRls(
    event,
    async (rtx) => {
      await raiseSortMemory(rtx)
      const tx = batchedReads(rtx)
      const w = resolveReportWindow(q, { now: new Date(clock.now) })
      const endIso = w.endIso <= clock.now ? w.endIso : w.startIso >= clock.now ? w.startIso : clock.now
      const window = { startIso: w.startIso, endIso }
      const days = { from: w.from, to: w.to <= clock.today ? w.to : clock.today }
      const [gate = null] = await withLiveCopy(
        tx,
        teammateId,
        [await resolveRollupGate(tx, window, clock.now, teammateId)],
        [window],
      )

      const kind = TOOL_DETAIL_KIND[q.tool]
      const [spend, bands, residency, engagement] = await Promise.all([
        meToolSpend(tx, teammateId, q.tool, { window, gate }, clock, (names) =>
          toolSessions(tx, teammateId, names, window, gate),
        ),
        kind === 'context-bands' ? teammateClaudeWindow(tx, teammateId, window, days, gate) : null,
        kind === 'context-bands' ? contextWindowResidency(tx, teammateId, days) : null,
        kind === 'engagement' ? copilotEngagement(tx, teammateId, window, gate) : null,
      ])

      // why(invariant): the surfaces are the tool's own amount split, so they are cut to the cents its row states.
      const inRow = <T extends { usd: number }>(xs: readonly T[], keyOf: (x: T) => string) =>
        partCentsNear(xs, keyOf, Math.round(Number(spend.usd) * 100), false).map(({ cents, ...x }) => ({ ...x, usd: centsUsd(cents) }))
      const split = engagement?.surfaces?.mode === 'money' ? engagement.surfaces : null

      return {
        ...spend,
        ...(bands && residency
          ? {
              claude: {
                sessions: spend.sessions ?? 0,
                active_days: bands.activeDays,
                web_searches: bands.webSearches,
                web_searches_note: bands.webSearchesNote,
                surfaces: inRow(bands.surfaces.map((s) => ({ tool: s.tool, usd: s.usd })), (s) => s.tool),
              },
              context_residency: residency,
            }
          : {}),
        ...(kind === 'engagement' ? { copilot: engagement && split ? { ...engagement, surfaces: { ...split, items: inRow(split.items.map((s) => ({ ...s, usd: Number(s.usd) })), (s) => s.surface) } } : engagement } : {}),
      }
    },
    { isolationLevel: 'repeatable read' },
  )
})
