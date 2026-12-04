import { defineEventHandler, createError, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../../auth/rbac'
import { isPlatformAdmin } from '../../../../../shared/auth/roles'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { requireUuidParam } from '../../../../utils/require-uuid-param'
import { clientAddress } from '../../../../utils/client-address'

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  if (!(isPlatformAdmin(caller.role))) {
    throw createError({
      statusCode: 403,
      statusMessage: 'Forbidden',
      data: {
        type: 'https://tokenscope.example.com/errors/forbidden',
        title: 'Forbidden',
        status: 403,
        detail: 'Directory-exclusion patterns are org-wide config; requires an Admin.',
      },
    })
  }
  assertSameOrigin(event)
  const id = requireUuidParam(event, 'id', 'exclusion pattern id')
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const removed = [
      ...(await tx.execute<{ pattern: string }>(sql`
        DELETE FROM directory_exclusion_pattern WHERE id = ${id}::uuid RETURNING pattern
      `)),
    ][0]
    if (!removed) {
      throw createError({ statusCode: 404, statusMessage: 'Exclusion pattern not found' })
    }
    await recordAuditEvent(tx, {
      eventType: 'directory-exclusion-removed',
      actorTeammateId: caller.teammateId,
      subjectKind: 'platform',
      payload: { pattern: removed.pattern },
      ipAddress: ip,
      userAgent: ua,
    })
    return { id, pattern: removed.pattern, removed: true }
  })
})
