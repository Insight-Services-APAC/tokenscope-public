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
  const { today } = requestClock(event)
  // why(invariant): trying again keeps the first start day, so a second press never resets the fortnight already counted.
  const rows = await withRequestRls(event, (tx) =>
    tx.execute<{ started_on: string }>(sql`
      INSERT INTO insight_trial (teammate_id, finding_id, started_on)
      VALUES (${session.teammateId}::uuid, ${parsed.data}, ${today}::date)
      ON CONFLICT (teammate_id, finding_id) DO UPDATE SET finding_id = EXCLUDED.finding_id
      RETURNING started_on::text AS started_on
    `),
  )
  return { trying: parsed.data, started_on: [...rows][0]?.started_on ?? today }
})
