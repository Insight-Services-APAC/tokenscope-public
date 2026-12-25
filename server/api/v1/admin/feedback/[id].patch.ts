import { defineEventHandler } from 'h3'
import { recordAuditEvent } from '../../../../db/audit'
import { withRequestRls } from '../../../../db/request-rls'
import { getPublicRequestURL } from '../../../../utils/public-url'
import { requestClock } from '../../../../utils/request-clock'
import { requireUuidParam } from '../../../../utils/require-uuid-param'
import { readValidated } from '../../../../utils/validated-body'
import { askedFrom, notFound, requireFeedbackAdmin } from '../../../../feedback/guard'
import { goesToGithub } from '../../../../feedback/github/queue'
import { sendSoon } from '../../../../feedback/github/run'
import { countAsNew, stopCountingAsNew, tellSender } from '../../../../feedback/notices'
import { addMessage, adminFeedbackDetail, lockFeedback, setState } from '../../../../feedback/store'
import { FeedbackAnswerBody, type AdminFeedbackDetail } from '../../../../../shared/schemas/feedback'

export default defineEventHandler(async (event): Promise<AdminFeedbackDetail> => {
  const admin = await requireFeedbackAdmin(event)
  const id = requireUuidParam(event, 'id', 'feedback id')
  const body = await readValidated(event, FeedbackAnswerBody)
  const clock = requestClock(event)
  const row = { actorTeammateId: admin.teammateId, subjectKind: 'feedback', subjectId: id, ...askedFrom(event) }

  const { detail, toGithub } = await withRequestRls(event, async (tx) => {
    const found = await lockFeedback(tx, id)
    if (!found) throw notFound()
    const state = body.state !== undefined && body.state !== found.state ? body.state : null
    const toGithub = body.text !== undefined && (await goesToGithub(tx, id))
    if (body.text !== undefined) {
      await addMessage(tx, id, { author: admin.teammateId, fromAdmin: true, text: body.text, toGithub }, clock)
      await recordAuditEvent(tx, { eventType: 'feedback-answered', payload: {}, ...row })
    }
    if (state !== null) {
      await setState(tx, id, state, clock)
      if (state === 'new') await countAsNew(tx, id, found.kind)
      else await stopCountingAsNew(tx, id)
      await recordAuditEvent(tx, { eventType: 'feedback-state-set', payload: { from: found.state, to: state }, ...row })
    }
    if (body.text !== undefined || state !== null) {
      await tellSender(
        tx,
        { id, senderId: found.teammate_id, text: found.text },
        { by: admin.displayName, answer: body.text ?? null, state },
      )
    }
    return { detail: (await adminFeedbackDetail(tx, id, getPublicRequestURL(event).origin))!, toGithub }
  })
  if (toGithub) sendSoon(id)
  return detail
})
