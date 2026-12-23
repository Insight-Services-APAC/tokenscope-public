import { defineEventHandler, getValidatedQuery } from 'h3'
import { RecentWindowQuery, type RecentUsage } from '../../../../../shared/schemas/usage'
import { codexLowerBoundUsd } from '../../../../../shared/usage/openai-surface'
import { requireAuth } from '../../../../auth/rbac'
import { batchedReads } from '../../../../db/batched-reads'
import { withRequestRls } from '../../../../db/request-rls'
import { meRecentSpend } from '../../../../usage/me-recent-spend'
import { chartWindow } from '../../../../usage/me-usage-spend'
import { requestClock } from '../../../../utils/request-clock'

export default defineEventHandler(async (event): Promise<RecentUsage> => {
  const session = await requireAuth(event)
  const { window } = await getValidatedQuery(event, (d) => RecentWindowQuery.parse(d))
  const clock = requestClock(event)
  // why(security): only the caller's own usage is read; the teammate id comes from the session, never from the request
  const { teammateId } = session

  return await withRequestRls(
    event,
    async (rtx) => {
      const tx = batchedReads(rtx)
      const chart = await meRecentSpend(tx, teammateId, chartWindow(clock, window), clock)
      // why(invariant): today is still filling, so it is in the total but in no average.
      const finished = chart.series.filter((d) => d.day <= clock.settledThrough)
      const activeDays = finished.length

      return {
        window_days: window,
        // why(invariant): with some of it unpriced the total is a floor, rounded down from the exact sum.
        total_cost_usd: chart.unpriced ? codexLowerBoundUsd(chart.totalUsd).toFixed(2) : chart.windowUsd,
        total_tokens: chart.tokens,
        active_days: activeDays,
        cost_per_active_day: activeDays > 0 ? (finished.reduce((a, d) => a + Number(d.cost_usd), 0) / activeDays).toFixed(2) : null,
        ...(chart.unpriced ? { incomplete: true as const } : {}),
        series: chart.series,
        by_model: chart.byModel,
      }
    },
    { isolationLevel: 'repeatable read' },
  )
})
