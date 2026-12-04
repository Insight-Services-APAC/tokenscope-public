import { createError, defineEventHandler } from 'h3'
import { z } from 'zod'
import { sql } from 'drizzle-orm'
import { requireAuth } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { requestClock } from '../../../../utils/request-clock'
import { readValidated } from '../../../../utils/validated-body'
import { RECAP_SEEN_ID, recapMonthFor } from '../../../../usage/month-recap'

const Body = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) })

// why(invariant): the browser reports the full review once it has shown it, so every later Home visit that month, on any device, gets the one-line form; recorded server-side like the dismissal, never in browser storage.
export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const session = await requireAuth(event)
  const body = await readValidated(event, Body)
  const { month } = recapMonthFor(requestClock(event).today)
  if (body.month !== month) {
    throw createError({ statusCode: 409, statusMessage: 'This review is out of date: reload Home to see the current one.' })
  }
  await withRequestRls(event, (tx) =>
    tx.execute(sql`
      INSERT INTO insight_ack (teammate_id, finding_id, month)
      VALUES (${session.teammateId}::uuid, ${RECAP_SEEN_ID}, ${month})
      ON CONFLICT (teammate_id, finding_id, month) DO NOTHING`),
  )
  return { seen: true as const, month }
})
