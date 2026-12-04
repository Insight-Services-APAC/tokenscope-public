import { createError, defineEventHandler, getRouterParam, getValidatedQuery } from 'h3'
import { z } from 'zod'
import { RecentWindowQuery, type ActivityDetail } from '../../../../../shared/schemas/usage'
import { requireAuth } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { fetchActivityDetail } from '../../../../usage/activity-detail'

export default defineEventHandler(async (event): Promise<ActivityDetail> => {
  const session = await requireAuth(event)
  const parsed = z.string().min(1).max(128).safeParse(getRouterParam(event, 'activity') ?? '')
  if (!parsed.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid activity' })
  }
  const { window } = await getValidatedQuery(event, (d) => RecentWindowQuery.parse(d))

  return await withRequestRls(event, (tx) => fetchActivityDetail(tx, session.teammateId, parsed.data, window))
})
