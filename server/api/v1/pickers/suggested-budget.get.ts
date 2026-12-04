import { defineEventHandler } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../auth/rbac'
import { getValidated } from '../../../utils/validated-body'
import { requestClock } from '../../../utils/request-clock'
import { withRequestRls } from '../../../db/request-rls'
import { ProjectTypeSchema } from '../../../projects/schemas'
import { suggestMonthlyBudget } from '../../../projects/budget-suggestion'

const Query = z.object({ type: ProjectTypeSchema, region_id: z.string().uuid() })

export default defineEventHandler(async (event) => {
  await requireAuth(event)
  const query = await getValidated(event, Query)
  const { settledThrough } = requestClock(event)
  return await withRequestRls(event, async (tx) => ({
    suggestion: await suggestMonthlyBudget(tx, { type: query.type, regionId: query.region_id }, settledThrough),
  }))
})
