import { defineEventHandler, createError, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole, requireRegionScopeOrNotFound } from '../../../../../auth/rbac'
import { isPlatformAdmin } from '../../../../../../shared/auth/roles'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../db/audit'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import { clientAddress } from '../../../../../utils/client-address'

interface DeletedRow extends Record<string, unknown> {
  provider: string
  external_org_id: string
  display_name: string
  region_id: string | null
}

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)
  const id = requireUuidParam(event, 'id', 'provider-org id')
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const deleted = await tx.execute<DeletedRow>(sql`
      DELETE FROM provider_org WHERE id = ${id}::uuid
      RETURNING provider, external_org_id, display_name, region_id::text AS region_id
    `)
    const row = [...deleted][0]
    const notFound = () =>
      createError({
        statusCode: 404,
        statusMessage: 'Provider org not found',
        data: {
          type: 'https://tokenscope.example.com/errors/not-found',
          title: 'Provider org not found',
          status: 404,
          detail: 'No provider_org matches the supplied id.',
        },
      })
    if (!row) throw notFound()

    // why(security): a foreign-region denial must be the identical 404 an unknown id gets, or it is an existence oracle.
    if (row.region_id) await requireRegionScopeOrNotFound(event, row.region_id, notFound())
    else if (!isPlatformAdmin(caller.role)) {
      throw createError({
        statusCode: 403,
        statusMessage: 'Forbidden',
        data: {
          type: 'https://tokenscope.example.com/errors/forbidden',
          title: 'Forbidden',
          status: 403,
          detail: 'An unmapped provider org (no region) is estate-wide; only an Admin may write it.',
        },
      })
    }

    await recordAuditEvent(tx, {
      eventType: 'provider-org-deleted',
      actorTeammateId: caller.teammateId,
      subjectKind: 'provider-org',
      subjectId: id,
      payload: {
        provider: row.provider,
        external_org_id: row.external_org_id,
        display_name: row.display_name,
      },
      ipAddress: ip,
      userAgent: ua,
    })

    return { id, deleted: true }
  })
})
