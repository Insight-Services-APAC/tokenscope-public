import { createError, defineEventHandler, getValidatedQuery } from 'h3'
import { requireAuth } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { previewSwitches } from '../../../db/preview-features'
import { batchedReads } from '../../../db/batched-reads'
import { fetchActivityPage } from '../../../usage/activity-list'
import { sessionHistoryGateFor } from '../../../usage/session-rows'
import { resolveRollupCoverage } from '../../../usage/rollup-gate'
import { requestClock } from '../../../utils/request-clock'
import { timePhase } from '../../../observability/request-timing'
import { ActivityListQuery, type ActivityListResponse } from '#shared/schemas/activity'

export default defineEventHandler(async (event): Promise<ActivityListResponse> => {
  const session = await timePhase('auth', () => requireAuth(event))
  const { cursor, limit, ...filters } = await getValidatedQuery(event, (d) =>
    ActivityListQuery.parse(d),
  )

  try {
    const page = await withRequestRls(
      event,
      async (tx) => {
        const btx = batchedReads(tx)
        const nowIso = new Date(requestClock(event).now).toISOString()
        const coverage =
          filters.kind === 'all' || filters.kind === 'session'
            ? resolveRollupCoverage(btx, nowIso, session.teammateId)
            : null
        coverage?.catch(() => {})
        try {
          const on = await previewSwitches(btx)
          return await fetchActivityPage(tx, session.teammateId, filters, {
            limit,
            cursor,
            withBreakdowns: true,
            withDeviceNames: true,
            withCountsTowards: on['ai-budget'],
            m365: on['m365-copilot'],
            today: requestClock(event).today,
            ...(coverage
              ? {
                  sessionHistory: async () =>
                    sessionHistoryGateFor(tx, await coverage, nowIso, session.teammateId, 'activity'),
                }
              : {}),
            rankDb: btx,
          })
        } finally {
          await coverage?.catch(() => {})
        }
      },
      { isolationLevel: 'repeatable read' },
    )
    return {
      rows: page.rows,
      next_cursor: page.nextCursor,
      has_more: page.hasMore,
    }
  } catch (e: unknown) {
    if (e instanceof Error && e.message === 'activity-list: invalid cursor') {
      throw createError({ statusCode: 400, statusMessage: 'Invalid cursor' })
    }
    throw e
  }
})
