import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { getValidated } from '../../../../utils/validated-body'
import { LIKE_ESCAPE, escapeLikeLiteral } from '../../../../utils/sql-like'
import { listedPersonSql } from '../../../../db/person-facts'

const Query = z.object({
  q: z.string().trim().min(2),
  limit: z.coerce.number().int().positive().max(25).default(10),
})

interface Row extends Record<string, unknown> {
  id: string
  display_name: string | null
  email: string
  role: string
  region_id: string
}

export default defineEventHandler(async (event) => {
  await requireRole(event, 'platform-admin')
  const query = await getValidated(event, Query)

  return await withRequestRls(event, async (tx) => {
    const like = `%${escapeLikeLiteral(query.q)}%`
    const rows = await tx.execute<Row>(sql`
      SELECT id::text AS id, display_name, email, role, region_id::text AS region_id
      FROM teammate
      WHERE is_active = TRUE AND provisional IS NOT TRUE AND ${listedPersonSql(sql`teammate`)}
        AND (display_name ILIKE ${like} ESCAPE ${LIKE_ESCAPE} OR email ILIKE ${like} ESCAPE ${LIKE_ESCAPE})
      ORDER BY display_name NULLS LAST, email
      LIMIT ${query.limit}
    `)

    return {
      results: [...rows].map((r) => ({
        id: r.id,
        display_name: r.display_name,
        email: r.email,
        role: r.role,
        region_id: r.region_id,
      })),
    }
  })
})
