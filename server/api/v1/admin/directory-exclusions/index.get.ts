import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'

export default defineEventHandler(async (event) => {
  await requireRole(event, 'admin')
  return await withRequestRls(event, async (tx) => {
    const rows = await tx.execute<{
      id: string
      pattern: string
      note: string | null
      created_at: string
    }>(sql`
      SELECT id::text AS id, pattern, note, created_at::text AS created_at
        FROM directory_exclusion_pattern
       ORDER BY lower(pattern)
    `)
    return { patterns: [...rows] }
  })
})
