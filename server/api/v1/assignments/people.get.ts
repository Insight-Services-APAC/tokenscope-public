import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireAuth } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { getValidated } from '../../../utils/validated-body'
import { LIKE_ESCAPE, escapeLikeLiteral } from '../../../utils/sql-like'
import { requireAssignmentsOn } from '../../../assignments/http'
import { peopleAuthorityPredicate } from '../../../assignments/authority'
import type { AssignablePerson } from '../../../../shared/schemas/usage-assignment'
import { listedPersonSql } from '../../../db/person-facts'

const Query = z
  .object({
    q: z.string().trim().min(2).max(100),
    limit: z.coerce.number().int().positive().max(25).default(10),
  })
  .strict()

export default defineEventHandler(async (event): Promise<{ people: AssignablePerson[] }> => {
  await requireAssignmentsOn(event)
  const session = await requireAuth(event)
  const query = await getValidated(event, Query)
  return await withRequestRls(event, async (tx) => {
    const like = `%${escapeLikeLiteral(query.q)}%`
    const rows = await tx.execute<AssignablePerson & Record<string, unknown>>(sql`
      SELECT t.id::text AS id, COALESCE(t.display_name, t.email) AS name, t.email,
             u.display_name AS unit, (t.signed_in_at IS NOT NULL) AS "signedIn"
        FROM teammate t JOIN org_unit u ON u.id = t.org_unit_id
       WHERE t.is_active AND NOT t.provisional AND ${listedPersonSql(sql`t`)}
         AND (t.display_name ILIKE ${like} ESCAPE ${LIKE_ESCAPE} OR t.email ILIKE ${like} ESCAPE ${LIKE_ESCAPE})
         AND ${peopleAuthorityPredicate(session, 'u')}
       ORDER BY t.display_name NULLS LAST, t.email
       LIMIT ${query.limit}`)
    return { people: [...rows].map((r) => ({ id: r.id, name: r.name, email: r.email, unit: r.unit, signedIn: r.signedIn === true })) }
  })
})
