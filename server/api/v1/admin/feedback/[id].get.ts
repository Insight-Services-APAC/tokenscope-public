import { defineEventHandler } from 'h3'
import { withRequestRls } from '../../../../db/request-rls'
import { getPublicRequestURL } from '../../../../utils/public-url'
import { requireUuidParam } from '../../../../utils/require-uuid-param'
import { notFound, requireFeedbackAdmin } from '../../../../feedback/guard'
import { adminFeedbackDetail } from '../../../../feedback/store'
import type { AdminFeedbackDetail } from '../../../../../shared/schemas/feedback'

export default defineEventHandler(async (event): Promise<AdminFeedbackDetail> => {
  await requireFeedbackAdmin(event)
  const id = requireUuidParam(event, 'id', 'feedback id')
  const detail = await withRequestRls(event, (tx) => adminFeedbackDetail(tx, id, getPublicRequestURL(event).origin))
  if (!detail) throw notFound()
  return detail
})
