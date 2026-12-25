import { defineEventHandler, setResponseHeaders } from 'h3'
import { recordAuditEvent } from '../../../../../db/audit'
import { withRequestRls } from '../../../../../db/request-rls'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import { askedFrom, refusal, requireFeedbackAdmin } from '../../../../../feedback/guard'
import { pictureOf } from '../../../../../feedback/store'

export default defineEventHandler(async (event): Promise<Buffer> => {
  const admin = await requireFeedbackAdmin(event)
  const id = requireUuidParam(event, 'id', 'feedback id')
  const picture = await withRequestRls(event, async (tx) => {
    const found = await pictureOf(tx, id)
    if (!found) throw refusal(404, 'Not Found', 'This feedback has no picture, or it was deleted.')
    await recordAuditEvent(tx, {
      eventType: 'feedback-picture-shown',
      actorTeammateId: admin.teammateId,
      subjectKind: 'feedback',
      subjectId: id,
      payload: {},
      ...askedFrom(event),
    })
    return found
  })
  setResponseHeaders(event, {
    'content-type': picture.type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  return picture.bytes
})
