import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { WEEK_DAYS } from '../../../../alerts/mail/route'
import { resolveMailStatus } from '../../../../alerts/mail/settings'

export default defineEventHandler(async (event) => {
  await requireRole(event, 'admin')
  const { s, lastRun } = await withRequestRls(event, async (tx) => {
    const s = await resolveMailStatus(tx, { values: false })
    const [r] = [
      ...(await tx.execute<{ finished_at: string | null; status: string; result: Record<string, unknown> | null }>(sql`
        SELECT to_char(finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS finished_at, status, result
          FROM worker_run WHERE worker_name = 'alert-mail'
         ORDER BY started_at DESC LIMIT 1`)),
    ]
    return { s, lastRun: r ?? null }
  })
  const num = (k: string) => {
    const v = lastRun?.result?.[k]
    return typeof v === 'number' ? v : null
  }
  const REASONS = ['temporary', 'auth', 'sender', 'unreachable', 'message'] as const
  const stopped = lastRun?.result?.stoppedBy as { reason?: unknown; detail?: unknown; route?: unknown } | undefined
  const stoppedBy =
    stopped && REASONS.includes(stopped.reason as (typeof REASONS)[number]) && (stopped.route === 'acs' || stopped.route === 'smtp')
      ? {
          reason: stopped.reason as (typeof REASONS)[number],
          detail: typeof stopped.detail === 'string' ? stopped.detail.slice(0, 80) : '',
          route: stopped.route as 'acs' | 'smtp',
        }
      : null
  return {
    status: s.status,
    route: s.status === 'configured' ? s.route.name : s.status === 'not-supported' ? s.route : s.status === 'incomplete' ? s.route : null,
    missing: s.status === 'incomplete' ? s.missing : [],
    relay: s.status === 'configured' && s.relay ? s.relay : null,
    schedule:
      s.status === 'configured'
        ? { summaryHourUtc: s.schedule.summaryHourUtc, weeklyDay: WEEK_DAYS[s.schedule.weeklyDay] }
        : null,
    lastRun: lastRun
      ? {
          at: lastRun.finished_at,
          status: lastRun.status,
          people: num('people'),
          queued: (num('queuedAtOnce') ?? 0) + (num('queuedSummaries') ?? 0),
          sent: num('sent'),
          failed: num('failed'),
          heldByCap: num('heldByCap'),
          heldByDailyLimit: num('heldByDailyLimit'),
          deferred: num('deferred'),
          setAside: num('setAside'),
          peopleSkipped: num('peopleSkipped'),
          expired: num('expired'),
          stoppedBy,
        }
      : null,
  }
})
