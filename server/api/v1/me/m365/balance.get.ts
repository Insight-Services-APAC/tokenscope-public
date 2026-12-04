import { defineEventHandler } from 'h3'
import { requireAuth } from '../../../../auth/rbac'
import { requireM365Preview } from '../../../../m365/gate'
import { withRequestRls } from '../../../../db/request-rls'
import { requestClock } from '../../../../utils/request-clock'
import { myM365Balance } from '../../../../m365/my-balance'

export default defineEventHandler(async (event) => {
  await requireM365Preview(event)
  const session = await requireAuth(event)
  const clock = requestClock(event)
  return await myM365Balance((fn) => withRequestRls(event, fn), session.teammateId, clock.today, { nowMs: Date.parse(clock.now) })
})
