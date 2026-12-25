import { defineEventHandler, getHeader, setResponseStatus } from 'h3'
import { useRuntimeConfig } from 'nitropack/runtime'
import { recordAuditEvent } from '../../../../db/audit'
import { withRequestRls } from '../../../../db/request-rls'
import { requestClock } from '../../../../utils/request-clock'
import { trustedPublicOrigin } from '../../../../utils/public-url'
import { readValidated } from '../../../../utils/validated-body'
import { askedFrom, refusal, requireSender } from '../../../../feedback/guard'
import { queueIssue } from '../../../../feedback/github/queue'
import { sendSoon } from '../../../../feedback/github/run'
import { countAsNew } from '../../../../feedback/notices'
import { readPicture } from '../../../../feedback/picture'
import { feedbackSettings } from '../../../../feedback/settings'
import { createFeedback, myFeedback } from '../../../../feedback/store'
import { browserName } from '../../../../feedback/wording'
import { FEEDBACK_PER_DAY, FeedbackCreateBody, type MyFeedback } from '../../../../../shared/schemas/feedback'

export default defineEventHandler(async (event): Promise<{ feedback: MyFeedback }> => {
  const session = await requireSender(event)
  const body = await readValidated(event, FeedbackCreateBody)

  const { feedback, toGithub } = await withRequestRls(event, async (tx) => {
    const settings = await feedbackSettings(tx)
    if (!settings.enabled) throw refusal(403, 'Forbidden', 'Feedback is turned off.')
    if (body.picture && !settings.pictures) throw refusal(403, 'Forbidden', 'Pictures are not allowed with feedback.')
    const picture = body.picture ? readPicture(body.picture) : null
    if (picture && 'refused' in picture) throw refusal(400, 'Bad Request', picture.refused)

    const id = await createFeedback(
      tx,
      session.teammateId,
      body,
      {
        role: session.role,
        version: String(useRuntimeConfig().public.appVersion || 'unknown'),
        browser: browserName(getHeader(event, 'user-agent')),
        picture: picture?.bytes ?? null,
      },
      requestClock(event),
    )
    if (id === null) {
      throw refusal(429, 'Too Many Requests', `You sent ${FEEDBACK_PER_DAY} pieces of feedback today, the most for one day. You can send more tomorrow (UTC).`)
    }
    await countAsNew(tx, id, body.kind)
    if (settings.issues && settings.repository !== null) {
      await queueIssue(tx, id, settings.repository, trustedPublicOrigin(event), requestClock(event).now)
    }
    await recordAuditEvent(tx, {
      eventType: 'feedback-sent',
      actorTeammateId: session.teammateId,
      subjectKind: 'feedback',
      subjectId: id,
      payload: { kind: body.kind, picture: picture !== null },
      ...askedFrom(event),
    })
    return { feedback: (await myFeedback(tx, session.teammateId, id))[0]!, toGithub: settings.issues }
  })
  if (toGithub) sendSoon(feedback.id)
  setResponseStatus(event, 201)
  return { feedback }
})
