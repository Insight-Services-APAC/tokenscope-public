import { defineEventHandler, createError, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../db/audit'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import { clientAddress } from '../../../../../utils/client-address'

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const id = requireUuidParam(event, 'id', 'system identity id')
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const [row] = [
      ...(await tx.execute<{ name: string; was_revoked: boolean }>(sql`
        WITH prior AS (SELECT id, name, (revoked_at IS NOT NULL) AS was_revoked FROM system_client WHERE id = ${id}::uuid FOR UPDATE),
             upd AS (
               UPDATE system_client c SET revoked_at = now(), revoked_by = ${caller.teammateId}::uuid
                FROM prior WHERE c.id = prior.id AND NOT prior.was_revoked
                RETURNING c.id)
        SELECT name, was_revoked FROM prior`)),
    ]
    if (!row) {
      throw createError({
        statusCode: 404,
        statusMessage: 'System identity not found',
        data: { type: 'https://tokenscope.example.com/errors/not-found', title: 'System identity not found', status: 404, detail: 'No system identity has that id.' },
      })
    }
    if (!row.was_revoked) {
      await recordAuditEvent(tx, {
        eventType: 'system-client-revoked',
        actorTeammateId: caller.teammateId,
        subjectKind: 'system-client',
        subjectId: id,
        payload: { name: row.name },
        ipAddress: ip,
        userAgent: ua,
      })
    }
    return { id, revoked: true, already_revoked: row.was_revoked }
  })
})
