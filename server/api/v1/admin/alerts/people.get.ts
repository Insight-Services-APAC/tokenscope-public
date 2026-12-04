import { createError, defineEventHandler, getValidatedQuery } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole } from '../../../../auth/rbac'
import { isPlatformAdmin } from '../../../../../shared/auth/roles'
import { withRequestRls } from '../../../../db/request-rls'
import { LIKE_ESCAPE, escapeLikeLiteral } from '../../../../utils/sql-like'

const Query = z.object({ q: z.string().trim().min(2).max(120) })

export default defineEventHandler(async (event) => {
  const session = await requireRole(event, 'admin')
  const { q } = await getValidatedQuery(event, (d) => {
    const r = Query.safeParse(d)
    if (!r.success) throw createError({ statusCode: 400, statusMessage: 'Type at least two letters' })
    return r.data
  })
  const like = `%${escapeLikeLiteral(q)}%`
  const people = await withRequestRls(event, async (tx) => [
    ...(await tx.execute<{ id: string; name: string; email: string }>(sql`
      SELECT t.id::text AS id, COALESCE(NULLIF(t.display_name, ''), t.email) AS name, t.email
        FROM teammate t
       WHERE t.is_active AND t.signed_in_at IS NOT NULL
         AND (${isPlatformAdmin(session.role)}::boolean OR t.region_id = ${session.regionId}::uuid OR t.role = 'platform-admin')
         AND (t.display_name ILIKE ${like} ESCAPE ${LIKE_ESCAPE} OR t.email ILIKE ${like} ESCAPE ${LIKE_ESCAPE})
       ORDER BY COALESCE(NULLIF(t.display_name, ''), t.email)
       LIMIT 10`)),
  ])
  return { people }
})
