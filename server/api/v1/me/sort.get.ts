import { defineEventHandler } from 'h3'
import type { MySortResponse } from '../../../../shared/schemas/my-month'
import { requireAuth } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { mySort } from '../../../usage/my-sort'
import { requestClock } from '../../../utils/request-clock'

export default defineEventHandler(async (event): Promise<MySortResponse> => {
  const session = await requireAuth(event)
  return await withRequestRls(event, (tx) => mySort(tx, session.teammateId, requestClock(event)), { isolationLevel: 'repeatable read' })
})
