import { createError, defineEventHandler } from 'h3'
import { requireAuth } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { fetchSessionsOnDay } from '../../../../usage/activity-list'
import { getValidated } from '../../../../utils/validated-body'
import { ownDeviceNames } from '../../../../utils/device-names'
import { requestClock } from '../../../../utils/request-clock'
import { shiftUtcDay } from '../../../../../shared/reports/clock'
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
  const { found, names } = await withRequestRls(
    event,
    async (tx) => {
      const found = await fetchSessionsOnDay(tx, session.teammateId, day, USAGE_DAY_SESSION_CAP)
      const names = await ownDeviceNames(
        tx,
        session.teammateId,
        found.sessions.map((s) => s.instance_id),
      )
      return { found, names }
    },
    { isolationLevel: 'repeatable read' },
  )

  const total = found.sessions.reduce((a, s) => a + Number(s.cost_usd), 0)
  return {
    day,
    still_filling: day === clock.today,
    sessions: found.sessions.map((s) => ({
      session_id: s.id,
      device_name: s.instance_id ? (names.get(s.instance_id) ?? null) : null,
      first_at: s.first_at,
      last_at: s.last_at,
      cost_usd: Number(s.cost_usd).toFixed(2),
      projects: s.projects.map((p) => ({ ...p, cost_usd: Number(p.cost_usd).toFixed(6) })),
      windows: s.windows.map((w) => ({ start_min: w.start_min, cost_usd: Number(w.cost_usd).toFixed(6) })),
    })),
    total_usd: total.toFixed(2),
    truncated: found.truncated,
  }
})
