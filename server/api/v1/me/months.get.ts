import { defineEventHandler } from 'h3'
import type { MyMonthsResponse } from '../../../../shared/schemas/my-month'
import { requireAuth } from '../../../auth/rbac'
import { batchedReads } from '../../../db/batched-reads'
import { withRequestRls } from '../../../db/request-rls'
import { raiseSortMemory } from '../../../db/sort-memory'
import { loadMyMonths } from '../../../usage/my-month'
import { requestClock } from '../../../utils/request-clock'

export default defineEventHandler(async (event): Promise<MyMonthsResponse> => {
  const session = await requireAuth(event)
  const clock = requestClock(event)
  return await withRequestRls(event, async (rtx) => {
    await raiseSortMemory(rtx)
    return loadMyMonths(batchedReads(rtx), { teammateId: session.teammateId, clock })
  }, { isolationLevel: 'repeatable read' })
})
