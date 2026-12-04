import { createError, defineEventHandler, getRouterParam } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireAuth } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { FINDING_IDS } from '../../../../../usage/insights'

export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const session = await requireAuth(event)
  const parsed = z.enum(FINDING_IDS).safeParse(getRouterParam(event, 'id'))
  if (!parsed.success) {
    throw createError({ statusCode: 400, statusMessage: 'Unknown insight id' })
  }
  await withRequestRls(event, (tx) =>
    tx.execute(sql`
      DELETE FROM insight_trial
      WHERE teammate_id = ${session.teammateId}::uuid AND finding_id = ${parsed.data}
    `),
  )
  return { stopped: parsed.data }
})
