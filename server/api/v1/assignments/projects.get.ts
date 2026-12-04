import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireAuth } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { getValidated } from '../../../utils/validated-body'
import { LIKE_ESCAPE, escapeLikeLiteral } from '../../../utils/sql-like'
import { assignmentCtx, requireAssignmentsOn } from '../../../assignments/http'
import { runsProjectPredicate } from '../../../assignments/authority'
import type { AssignableProject } from '../../../../shared/schemas/usage-assignment'

const Query = z
  .object({
    q: z.string().trim().min(2).max(100).optional(),
    id: z.string().uuid().optional(),
    limit: z.coerce.number().int().positive().max(25).default(10),
  })
  .strict()

export default defineEventHandler(async (event): Promise<{ projects: AssignableProject[] }> => {
  await requireAssignmentsOn(event)
  const session = await requireAuth(event)
  const query = await getValidated(event, Query)
  const ctx = assignmentCtx(event)
  return await withRequestRls(event, async (tx) => {
    const runs = runsProjectPredicate(session, ctx.at, 'p', 'cou')
    const like = query.q ? `%${escapeLikeLiteral(query.q)}%` : null
    const match = query.id
      ? sql`p.id = ${query.id}::uuid`
      : like === null
        ? runs
        : sql`(p.display_name ILIKE ${like} ESCAPE ${LIKE_ESCAPE} OR p.code ILIKE ${like} ESCAPE ${LIKE_ESCAPE})`
    const rows = await tx.execute<AssignableProject & Record<string, unknown>>(sql`
      SELECT p.id::text AS id, p.code, p.display_name AS name, r.code AS "regionCode", ${runs} AS runs
        FROM project p
        JOIN region r ON r.id = p.region_id
        JOIN org_unit cou ON cou.id = p.cost_owning_unit_id
       WHERE (p.end_date IS NULL OR p.end_date > ${ctx.at}::timestamptz)
         AND ${match}
       ORDER BY 5 DESC, p.display_name, p.code
       LIMIT ${query.limit}`)
    return { projects: [...rows].map((r) => ({ id: r.id, code: r.code, name: r.name, regionCode: r.regionCode, runs: r.runs === true })) }
  })
})
