import { defineEventHandler, setResponseStatus } from 'h3'
import { recordAuditEvent } from '../../../../../db/audit'
import { withRequestRls } from '../../../../../db/request-rls'
import { requestClock } from '../../../../../utils/request-clock'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import { readValidated } from '../../../../../utils/validated-body'
import { askedFrom, notFound, refusal, requireSender } from '../../../../../feedback/guard'
import { goesToGithub } from '../../../../../feedback/github/queue'
import { sendSoon } from '../../../../../feedback/github/run'
import { countAsNew } from '../../../../../feedback/notices'
import { feedbackSettings } from '../../../../../feedback/settings'
import { addMessage, lockFeedback, myFeedback, setState } from '../../../../../feedback/store'
import { FeedbackMessageBody, type MyFeedback } from '../../../../../../shared/schemas/feedback'

export default defineEventHandler(async (event): Promise<{ feedback: MyFeedback }> => {
  const session = await requireSender(event)
  const id = requireUuidParam(event, 'id', 'feedback id')
  const body = await readValidated(event, FeedbackMessageBody)
  const clock = requestClock(event)

  const { feedback, toGithub } = await withRequestRls(event, async (tx) => {
    const found = await lockFeedback(tx, id, session.teammateId)
    if (!found) throw notFound()
    if (!(await feedbackSettings(tx)).enabled) throw refusal(403, 'Forbidden', 'Feedback is turned off.')
    const toGithub = await goesToGithub(tx, id)
    await addMessage(tx, id, { author: session.teammateId, fromAdmin: false, text: body.text, toGithub }, clock)
    if (found.state !== 'new') {
      await setState(tx, id, 'new', clock)
      await countAsNew(tx, id, found.kind)
    }
    await recordAuditEvent(tx, {
      eventType: 'feedback-written-back',
      actorTeammateId: session.teammateId,
      subjectKind: 'feedback',
      subjectId: id,
      payload: { from: found.state },
      ...askedFrom(event),
    })
    return { feedback: (await myFeedback(tx, session.teammateId, id))[0]!, toGithub }
  })
  if (toGithub) sendSoon(id)
  setResponseStatus(event, 201)
  return { feedback }
})
