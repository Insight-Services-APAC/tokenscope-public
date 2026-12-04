import { createError, defineEventHandler, readValidatedBody } from 'h3'
import { sql } from 'drizzle-orm'
import { assertSameOrigin } from '../../../../auth/csrf'
import { requireAuth } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { markRead } from '../../../../alerts'
import { InboxPatchBody } from '../../../../../shared/schemas/inbox'
import { recordAuditEvent } from '../../../../db/audit'
import { requireUuidParam } from '../../../../utils/require-uuid-param'

export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const session = await requireAuth(event)
  const id = requireUuidParam(event, 'id', 'inbox item id')
  const body = await readValidatedBody(event, (data) => InboxPatchBody.parse(data))

  await withRequestRls(event, async (tx) => {
    if (body.ack_state === 'unread' || body.ack_state === 'read' || body.ack_state === 'acknowledged') {
      const [other] = [
        ...(await tx.execute<{ id: string }>(sql`
          SELECT o.id::text AS id
            FROM inbox_item me
            JOIN inbox_item o ON o.recipient_teammate_id = me.recipient_teammate_id AND o.category = me.category
                             AND o.id <> me.id AND o.ack_state IN ('unread', 'read', 'acknowledged')
           WHERE me.id = ${id}::uuid AND me.recipient_teammate_id = ${session.teammateId}::uuid
             AND me.ack_state NOT IN ('unread', 'read', 'acknowledged')
           LIMIT 1`)),
      ]
      if (other) {
        throw createError({
          statusCode: 409,
          statusMessage: 'Another item of this kind is open and holds what is current.',
          data: { liveItemId: other.id },
        })
      }
    }
    const updated = await tx.execute<{ id: string }>(sql`
      UPDATE inbox_item
      SET ack_state = ${body.ack_state},
          ack_at = NOW(),
          ack_by = ${session.teammateId}::uuid
      WHERE id = ${id}::uuid
        AND recipient_teammate_id = ${session.teammateId}::uuid
      RETURNING id::text AS id
    `)

    if (updated.length === 0) {
      throw createError({ statusCode: 404, statusMessage: 'Inbox item not found' })
    }
    if (body.ack_state !== 'unread') await markRead(tx, id)

    // why(rls): the audit row shares the request-RLS transaction; a second write on the context-less pool would be refused under row security.
    await recordAuditEvent(tx, {
      eventType: 'inbox-acked',
      actorTeammateId: session.teammateId,
      actorSystem: 'inbox',
      subjectKind: 'inbox_item',
      subjectId: id,
      payload: { ack_state: body.ack_state },
    })
  })

  return { id, ack_state: body.ack_state }
})
