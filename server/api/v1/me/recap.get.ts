import { defineEventHandler } from 'h3'
import { requireAuth } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { batchedReads } from '../../../db/batched-reads'
import { requestClock } from '../../../utils/request-clock'
import { buildMonthRecap } from '../../../usage/month-recap'

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const clock = requestClock(event)
  return withRequestRls(event, (rtx) => buildMonthRecap(batchedReads(rtx), session.teammateId, clock), {
    isolationLevel: 'repeatable read',
  })
})
