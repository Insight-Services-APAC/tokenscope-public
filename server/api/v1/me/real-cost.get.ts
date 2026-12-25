import { createError, defineEventHandler } from 'h3'
import { MyMonthQuery, type RealCost } from '../../../../shared/schemas/my-month'
import { requireAuth } from '../../../auth/rbac'
import { batchedReads } from '../../../db/batched-reads'
import { withRequestRls } from '../../../db/request-rls'
import { raiseSortMemory } from '../../../db/sort-memory'
import { loadMyMonthCube } from '../../../usage/my-month'
import { buildRealCost } from '../../../utils/real-cost'
import { requestClock } from '../../../utils/request-clock'
import { getValidated } from '../../../utils/validated-body'

export default defineEventHandler(async (event): Promise<RealCost> => {
  const session = await requireAuth(event)
  const query = await getValidated(event, MyMonthQuery)
  const clock = requestClock(event)
  const current = clock.today.slice(0, 7)
  const month = query.month ?? current
  if (month > current) throw createError({ statusCode: 400, statusMessage: 'month: must not be in the future' })
  return await withRequestRls(event, async (rtx) => {
    await raiseSortMemory(rtx)
    const tx = batchedReads(rtx)
    const args = { teammateId: session.teammateId, clock, month }
    return buildRealCost(tx, { ...args, cube: await loadMyMonthCube(tx, args) })
  }, { isolationLevel: 'repeatable read' })
})
