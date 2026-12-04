import { defineEventHandler, readBody } from 'h3'
import { sql } from 'drizzle-orm'
import { assertSameOrigin } from '../../../../auth/csrf'
import { requireAuth } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { markRead } from '../../../../alerts'
import { recordAuditEvents } from '../../../../db/audit'
import {
  InboxBulkAllUnreadBody,
  InboxBulkIdsBody,
  type InboxBulkBody,
} from '../../../../../shared/schemas/inbox'
import { failValidation } from '../../../../utils/validated-body'
import { kindFiltersSql } from '../../../../inbox/filters'

export interface InboxBulkResult {
  ack_state: string
  changed: number
  not_changed: string[]
}

export default defineEventHandler(async (event): Promise<InboxBulkResult> => {
  assertSameOrigin(event)
  const session = await requireAuth(event)
  const raw = await readBody(event)
  const schema =
    raw && typeof raw === 'object' && 'all_unread' in (raw as object) ? InboxBulkAllUnreadBody : InboxBulkIdsBody
  const parsed = schema.safeParse(raw)
  if (!parsed.success) failValidation(parsed.error)
  const body = parsed.data as InboxBulkBody
  const me = session.teammateId

  return withRequestRls(event, async (tx) => {
    let changedIds: string[]
    let notChanged: string[] = []

    if ('ids' in body) {
      const ids = [...new Set(body.ids)]
      const stateGuard =
        body.ack_state === 'read' ? sql`ack_state = 'unread'` : sql`ack_state <> ${body.ack_state}`
      const rows = await tx.execute<{ id: string }>(sql`
        UPDATE inbox_item
           SET ack_state = ${body.ack_state}, ack_at = NOW(), ack_by = ${me}::uuid
         WHERE id IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})
           AND recipient_teammate_id = ${me}::uuid
           AND ${stateGuard}
        RETURNING id::text AS id
      `)
      changedIds = rows.map((r) => r.id)
      const changed = new Set(changedIds)
      notChanged = ids.filter((id) => !changed.has(id))
    } else {
      const rows = await tx.execute<{ id: string }>(sql`
        UPDATE inbox_item i
           SET ack_state = 'read', ack_at = NOW(), ack_by = ${me}::uuid
         WHERE i.recipient_teammate_id = ${me}::uuid
           AND i.ack_state = 'unread'
           ${kindFiltersSql(body.all_unread)}
        RETURNING i.id::text AS id
      `)
      changedIds = rows.map((r) => r.id)
    }

    await markRead(tx, changedIds)

    await recordAuditEvents(
      tx,
      changedIds.map((id) => ({
        eventType: 'inbox-acked',
        actorTeammateId: me,
        actorSystem: 'inbox',
        subjectKind: 'inbox_item',
        subjectId: id,
        payload: { ack_state: body.ack_state, bulk: 'ids' in body ? 'selected' : 'all-unread' },
      })),
    )

    return { ack_state: body.ack_state, changed: changedIds.length, not_changed: notChanged }
  })
})
