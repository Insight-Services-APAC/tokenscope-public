import { defineEventHandler, createError, getRouterParam } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole, requireRegionScopeOrNotFound } from '../../../../../auth/rbac'
import { withRequestRls } from '../../../../../db/request-rls'

interface RegionRow extends Record<string, unknown> {
  id: string
  code: string
  display_name: string
}

const CODE_SHAPE = /^[a-z0-9][a-z0-9-]{0,39}$/

// why(rbac): resolves the readable region address (/admin/regions/apac) to the
// region's id. The scope check runs on the resolved id and a denial reads as
// "not found", so a region admin cannot learn that another region's code exists.
export default defineEventHandler(async (event) => {
  await requireRole(event, 'admin')
  const code = (getRouterParam(event, 'code') ?? '').trim().toLowerCase()
  const notFound = createError({ statusCode: 404, statusMessage: 'Region not found' })
  if (!CODE_SHAPE.test(code)) throw notFound

  const rows = await withRequestRls(event, (tx) =>
    tx.execute<RegionRow>(sql`
      SELECT id::text AS id, code, display_name FROM region WHERE code = ${code} LIMIT 1
    `),
  )
  const row = [...rows][0]
  if (!row) throw notFound
  await requireRegionScopeOrNotFound(event, row.id, notFound)
  return { id: row.id, code: row.code, display_name: row.display_name }
})
