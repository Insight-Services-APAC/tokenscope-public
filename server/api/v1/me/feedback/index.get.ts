import { defineEventHandler } from 'h3'
import { withRequestRls } from '../../../../db/request-rls'
import { requestClock } from '../../../../utils/request-clock'
import { requireSender } from '../../../../feedback/guard'
import { feedbackSettings } from '../../../../feedback/settings'
import { leftToday, myFeedback } from '../../../../feedback/store'
import type { MyFeedbackList } from '../../../../../shared/schemas/feedback'

export default defineEventHandler(async (event): Promise<MyFeedbackList> => {
  const { teammateId } = await requireSender(event)
  return withRequestRls(event, async (tx) => {
    const settings = await feedbackSettings(tx)
    return {
      can_send: settings.enabled,
      pictures: settings.pictures,
      issues: settings.issues,
      left_today: await leftToday(tx, teammateId, requestClock(event)),
      items: await myFeedback(tx, teammateId),
    }
  })
})
