import { createError, getRouterParam, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole, requireRegionScope } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { isPlatformAdmin } from '../../../../../shared/auth/roles'
import { defineDecisionWritingHandler } from '../../../../reconciliation/open-decisions-refresh'
import { clientAddress } from '../../../../utils/client-address'

export default defineDecisionWritingHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)
  const id = z.string().uuid().safeParse(getRouterParam(event, 'id'))
  if (!id.success) throw createError({ statusCode: 400, statusMessage: 'Invalid rule id' })
  const orgWide = isPlatformAdmin(caller.role)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const found = await tx.execute<{
      id: string
      attribute: string
      match_value: string
      region_id: string
      org_unit_id: string | null
    }>(sql`
      SELECT id::text AS id, attribute, match_value, region_id::text AS region_id,
             org_unit_id::text AS org_unit_id
      FROM directory_region_rule WHERE id = ${id.data}::uuid LIMIT 1 FOR UPDATE
    `)
    const rule = [...found][0]
    if (!rule) throw createError({ statusCode: 404, statusMessage: 'No such rule' })

    if (!orgWide) {
      if (!rule.org_unit_id) {
        const detail =
          'That is an org-wide region rule — removing it changes which region everyone matching it lands in, so it takes global finance access.'
        throw createError({
          statusCode: 403,
          statusMessage: detail,
          data: {
            type: 'https://tokenscope.example.com/errors/forbidden',
            title: 'Forbidden',
            status: 403,
            detail,
          },
        })
      }
      await requireRegionScope(event, rule.region_id)
    }

    await tx.execute(sql`DELETE FROM directory_region_rule WHERE id = ${rule.id}::uuid`)

    await recordAuditEvent(tx, {
      eventType: 'region-rule-removed',
      actorTeammateId: caller.teammateId,
      subjectKind: 'directory_region_rule',
      subjectId: rule.id,
      payload: {
        attribute: rule.attribute,
        match_value: rule.match_value,
        region_id: rule.region_id,
        org_unit_id: rule.org_unit_id,
      },
      ipAddress: ip,
      userAgent: ua,
    })

    return { removed: true, id: rule.id }
  })
})
