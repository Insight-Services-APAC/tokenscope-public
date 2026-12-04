import { defineEventHandler } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { loadMyProjectCards } from '../../../../usage/my-project-cards'
import { requestClock } from '../../../../utils/request-clock'
import { getValidated } from '../../../../utils/validated-body'

const Query = z.object({ period: z.enum(['current', 'last']).default('current') })

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const { period } = await getValidated(event, Query)
  const clock = requestClock(event)
  return await withRequestRls(event, (tx) => loadMyProjectCards(tx, { teammateId: session.teammateId, clock, period }), {
    isolationLevel: 'repeatable read',
  })
})
