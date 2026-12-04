import { defineEventHandler, getValidatedQuery } from 'h3'
import { RecentWindowQuery, type RecentUsage } from '../../../../../shared/schemas/usage'
import { requireAuth } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { fetchDailySeries, fetchWindowTotals } from '../../../../usage/consumption'

export default defineEventHandler(async (event): Promise<RecentUsage> => {
  const session = await requireAuth(event)
  const { window } = await getValidatedQuery(event, (d) => RecentWindowQuery.parse(d))

  return await withRequestRls(event, async (tx) => {
    const [series, totals] = await Promise.all([
      fetchDailySeries(tx, 'teammate', session.teammateId, window),
      fetchWindowTotals(tx, 'teammate', session.teammateId, window),
    ])

    const activeDays = series.length
    const totalCost = totals.cost_usd
    const costPerActiveDay = activeDays > 0 ? (totalCost / activeDays).toFixed(2) : null

    return {
      window_days: window,
      total_cost_usd: totalCost.toFixed(2),
      total_tokens: totals.tokens,
      active_days: activeDays,
      cost_per_active_day: costPerActiveDay,
      series,
      by_model: totals.by_model,
    }
  })
})
