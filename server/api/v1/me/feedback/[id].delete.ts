import { defineEventHandler, setResponseStatus } from 'h3'
import { sql } from 'drizzle-orm'
import { recordAuditEvent } from '../../../../db/audit'
import { withRequestRls } from '../../../../db/request-rls'
import { requireUuidParam } from '../../../../utils/require-uuid-param'
import { askedFrom, notFound, requireSender } from '../../../../feedback/guard'
import { removeFeedback } from '../../../../feedback/remove'

export default defineEventHandler(async (event) => {
  const session = await requireSender(event)
  const id = requireUuidParam(event, 'id', 'feedback id')
  await withRequestRls(event, async (tx) => {
    const [gone] = await removeFeedback(tx, sql`f.id = ${id}::uuid AND f.teammate_id = ${session.teammateId}::uuid`)
    if (!gone) throw notFound()
    await recordAuditEvent(tx, {
      eventType: 'feedback-deleted',
      actorTeammateId: session.teammateId,
      subjectKind: 'feedback',
      subjectId: id,
      payload: { state: gone.state },
      ...askedFrom(event),
    })
  })
  setResponseStatus(event, 204)
  return null
})
