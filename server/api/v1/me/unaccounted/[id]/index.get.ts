import { createError, defineEventHandler, getRouterParam } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../../auth/rbac'
import { withRequestRls } from '../../../../../db/request-rls'
import { fetchProviderDayDetail } from '../../../../../usage/provider-day-detail'
import { isPreviewOn } from '../../../../../db/preview-features'
import { countsTowardsKey, fetchCountsTowards } from '../../../../../usage/counts-towards'
import type { ProviderDayDetail } from '#shared/schemas/provider-day'

export default defineEventHandler(async (event): Promise<ProviderDayDetail> => {
  const session = await requireAuth(event)
  const idParsed = z.string().uuid().safeParse(getRouterParam(event, 'id'))
  if (!idParsed.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid record id' })
  }

  const detail = await withRequestRls(event, async (tx) => {
    const found = await fetchProviderDayDetail(tx, session.teammateId, idParsed.data)
    if (!found || !(await isPreviewOn(tx, 'ai-budget'))) return found
    const countsTowards = (
      await fetchCountsTowards(tx, session.teammateId, { sessionIds: [], dayIds: [found.id] })
    ).get(countsTowardsKey('provider-day', found.id))
    return countsTowards ? { ...found, counts_towards: countsTowards } : found
  })

  if (!detail) {
    throw createError({
      statusCode: 404,
      statusMessage: 'Record not found',
      data: {
        type: 'https://tokenscope.example.com/errors/not-found',
        title: 'Record not found',
        status: 404,
        detail: 'No provider-recorded day with that id under your account.',
      },
    })
  }
  return detail
})
