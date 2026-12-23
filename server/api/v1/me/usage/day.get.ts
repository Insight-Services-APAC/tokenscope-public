import { createError, defineEventHandler } from 'h3'
import { requireAuth } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { fetchSessionsOnDay } from '../../../../usage/activity-list'
import { centsUsd, partCents, sumCents } from '../../../../usage/spend'
import { meRecentSpend } from '../../../../usage/me-recent-spend'
import { getValidated } from '../../../../utils/validated-body'
import { ownDeviceNames } from '../../../../utils/device-names'
import { requestClock } from '../../../../utils/request-clock'
import { shiftUtcDay } from '../../../../../shared/reports/clock'
import { codexLowerBoundUsd } from '../../../../../shared/usage/openai-surface'
import {
  UsageDayQuery,
  USAGE_DAY_RANGE_DAYS,
  USAGE_DAY_SESSION_CAP,
  type UsageDayResponse,
} from '../../../../../shared/schemas/usage-day'

export default defineEventHandler(async (event): Promise<UsageDayResponse> => {
  const session = await requireAuth(event)
  const { day } = await getValidated(event, UsageDayQuery)
  const clock = requestClock(event)
  if (day > clock.today || day < shiftUtcDay(clock.today, -USAGE_DAY_RANGE_DAYS)) {
    throw createError({ statusCode: 400, statusMessage: 'Day is outside the daily spend chart' })
  }

  // why(security): only the caller's own sessions are read; the teammate id comes from the session, never from the request
  const { found, names, spend } = await withRequestRls(
    event,
    async (tx) => {
      const found = await fetchSessionsOnDay(tx, session.teammateId, day, USAGE_DAY_SESSION_CAP)
      const names = await ownDeviceNames(
        tx,
        session.teammateId,
        found.sessions.map((s) => s.instance_id),
      )
      const window = {
        startIso: `${day}T00:00:00.000Z`,
        endIso: day === clock.today ? clock.now : `${shiftUtcDay(day, 1)}T00:00:00.000Z`,
      }
      const spend = await meRecentSpend(tx, session.teammateId, window, clock)
      return { found, names, spend }
    },
    { isolationLevel: 'repeatable read' },
  )

  const total = found.sessions.reduce((a, s) => a + Number(s.cost_usd), 0)
  // why(invariant): with some of it unpriced an amount is a floor, rounded down from the exact sum, for the day as for the sessions it holds.
  const unpricedSession = found.sessions.some((s) => s.unpriced)
  const unpricedDay = spend.unpriced || unpricedSession
  const usd = (exact: number, unpriced: boolean) => (unpriced ? codexLowerBoundUsd(exact).toFixed(2) : centsUsd(sumCents([exact])))
  const shown = partCents(found.sessions.map((s) => ({ ...s, usd: Number(s.cost_usd) })), (s) => s.id, total, unpricedDay)
  const totalUsd = usd(total, unpricedDay)
  const rest = unpricedDay ? codexLowerBoundUsd(spend.totalUsd - total) : Number(spend.windowUsd) - Number(totalUsd)
  return {
    day,
    still_filling: day === clock.today,
    sessions: shown.map((s) => ({
      session_id: s.id,
      device_name: s.instance_id ? (names.get(s.instance_id) ?? null) : null,
      first_at: s.first_at,
      last_at: s.last_at,
      cost_usd: centsUsd(s.cents),
      ...(s.unpriced ? { incomplete: true as const } : {}),
      ...(!s.unpriced && s.cents === 0 && s.usd > 0 ? { under_cent: true as const } : {}),
      projects: s.projects.map((p) => ({ ...p, cost_usd: Number(p.cost_usd).toFixed(6) })),
      windows: s.windows.map((w) => ({ start_min: w.start_min, cost_usd: Number(w.cost_usd).toFixed(6) })),
    })),
    total_usd: totalUsd,
    day_usd: unpricedDay ? usd(spend.totalUsd, true) : spend.windowUsd,
    rest_usd: Math.max(0, rest).toFixed(2),
    ...(unpricedDay ? { day_incomplete: true as const } : {}),
    truncated: found.truncated,
  }
})
