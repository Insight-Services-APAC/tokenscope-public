import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'

export default defineEventHandler(async (event) => {
  await requireRole(event, 'admin')
  const rows = await withRequestRls(event, (tx) =>
    tx.execute<{ id: string; code: string; display_name: string }>(sql`
      SELECT id::text AS id, code, display_name FROM region ORDER BY display_name, code
    `),
  )
  return { regions: [...rows] }
})
