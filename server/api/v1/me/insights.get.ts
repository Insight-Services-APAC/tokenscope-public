import { defineEventHandler } from 'h3'
import { requireAuth } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { batchedReads } from '../../../db/batched-reads'
import { raiseSortMemory } from '../../../db/sort-memory'
import { requestClock } from '../../../utils/request-clock'
import { loadMyInsights } from '../../../usage/my-insights'

// why(rbac): the signed-in person's own insights and trials; nothing in the request names anyone else.
export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const clock = requestClock(event)
  return withRequestRls(event, async (rtx) => {
    await raiseSortMemory(rtx)
    return loadMyInsights(batchedReads(rtx), session.teammateId, clock)
  }, { isolationLevel: 'repeatable read' })
})
