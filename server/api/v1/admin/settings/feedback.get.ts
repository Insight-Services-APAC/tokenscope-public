import { defineEventHandler } from 'h3'
import { withRequestRls } from '../../../../db/request-rls'
import { requireFeedbackAdmin } from '../../../../feedback/guard'
import { feedbackSettings } from '../../../../feedback/settings'
import type { FeedbackSettings } from '../../../../../shared/schemas/feedback'

export default defineEventHandler(async (event): Promise<FeedbackSettings> => {
  await requireFeedbackAdmin(event)
  return withRequestRls(event, (tx) => feedbackSettings(tx))
})
