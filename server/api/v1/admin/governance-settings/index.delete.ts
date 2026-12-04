import { defineEventHandler, createError, getQuery, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole, requireRegionScope } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { isGovernanceSettingKey } from '../../../../utils/governance-settings'
import { clientAddress } from '../../../../utils/client-address'

const Query = z.object({
  key: z.string().min(1).max(120),
  region_id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i),
})

function problem(statusCode: number, title: string, detail: string): never {
  throw createError({
    statusCode,
    statusMessage: title,
    data: {
      type: `https://tokenscope.example.com/errors/${statusCode === 404 ? 'not-found' : 'validation'}`,
      title,
      status: statusCode,
      detail,
    },
  })
}

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)
  const parsed = Query.safeParse(getQuery(event))
  if (!parsed.success) {
    problem(400, 'Invalid governance setting', 'key and region_id are required.')
  }
  const { key, region_id: regionId } = parsed.data
  if (!isGovernanceSettingKey(key)) {
    problem(400, 'Invalid governance setting', `Unknown governance setting key '${key}'.`)
  }
  await requireRegionScope(event, regionId)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const removed = await tx.execute<{ value_numeric: string }>(sql`
      DELETE FROM governance_setting
       WHERE key = ${key} AND scope_type = 'region' AND scope_id = ${regionId}::uuid
      RETURNING value_numeric::text AS value_numeric
    `)
    const row = [...removed][0]
    if (!row) {
      problem(404, 'No region value to remove', 'This region has no value for that setting; it already uses the company default.')
    }
    await recordAuditEvent(tx, {
      eventType: 'governance-setting-cleared',
      actorTeammateId: caller.teammateId,
      subjectKind: 'region',
      subjectId: regionId,
      payload: { key, scope: 'region', region_id: regionId, before: Number(row.value_numeric), after: null },
      ipAddress: ip,
      userAgent: ua,
    })
    return { key, scope: 'region', region_id: regionId, cleared: true }
  })
})
