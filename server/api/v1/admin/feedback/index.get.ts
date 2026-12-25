import { defineEventHandler } from 'h3'
import { withRequestRls } from '../../../../db/request-rls'
import { getValidated } from '../../../../utils/validated-body'
import { requireFeedbackAdmin } from '../../../../feedback/guard'
import { adminFeedbackList } from '../../../../feedback/store'
import { FeedbackListQuery, type AdminFeedbackList } from '../../../../../shared/schemas/feedback'

export default defineEventHandler(async (event): Promise<AdminFeedbackList> => {
  await requireFeedbackAdmin(event)
  const query = await getValidated(event, FeedbackListQuery)
  return withRequestRls(event, (tx) => adminFeedbackList(tx, query))
})
