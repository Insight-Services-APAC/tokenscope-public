import { createError, defineEventHandler, getRouterParam } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireAuth } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { FINDING_IDS } from '../../../../../usage/insights'
import { requestClock } from '../../../../../utils/request-clock'

export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const session = await requireAuth(event)
  const parsed = z.enum(FINDING_IDS).safeParse(getRouterParam(event, 'id'))
  if (!parsed.success) {
    throw createError({ statusCode: 400, statusMessage: 'Unknown insight id' })
  }
  const month = requestClock(event).today.slice(0, 7)
  // why(invariant): dismissing an insight also ends any trial of it, so a hidden insight never keeps reporting.
  await withRequestRls(event, async (tx) => {
    await tx.execute(sql`
      INSERT INTO insight_ack (teammate_id, finding_id, month)
      VALUES (${session.teammateId}::uuid, ${parsed.data}, ${month})
      ON CONFLICT (teammate_id, finding_id, month) DO NOTHING
    `)
    await tx.execute(sql`
      DELETE FROM insight_trial
      WHERE teammate_id = ${session.teammateId}::uuid AND finding_id = ${parsed.data}
    `)
  })
  return { acknowledged: parsed.data }
})
