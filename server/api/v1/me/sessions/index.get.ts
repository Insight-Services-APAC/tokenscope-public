import { defineEventHandler, getValidatedQuery } from 'h3'
import { MySessionsQuery, type MySessionsResponse } from '../../../../../shared/schemas/my-month'
import { requireAuth } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { mySessionsPage } from '../../../../usage/my-session-rows'
import { requestClock } from '../../../../utils/request-clock'

export default defineEventHandler(async (event): Promise<MySessionsResponse> => {
  const session = await requireAuth(event)
  const query = await getValidatedQuery(event, (d) => MySessionsQuery.parse(d))
  const clock = requestClock(event)
  const month = query.month ?? clock.today.slice(0, 7)
  return await withRequestRls(
    event,
    async (tx) => mySessionsPage(tx, session.teammateId, query, month, clock),
    { isolationLevel: 'repeatable read' },
  )
})
