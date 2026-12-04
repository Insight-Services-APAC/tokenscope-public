import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { getValidated } from '../../../../utils/validated-body'
import { activeProjectPredicate } from '../../../../db/project-predicates'
import { LIKE_ESCAPE, escapeLikeLiteral } from '../../../../utils/sql-like'
import { requireAgentCostOn } from '../../../../agent-cost/gate'
import { isPlatformAdmin } from '../../../../../shared/auth/roles'
import { AgentProjectSearchQuery, type AgentProjectOption } from '../../../../../shared/schemas/agent-cost'

export default defineEventHandler(async (event): Promise<{ projects: AgentProjectOption[] }> => {
  requireAgentCostOn(event)
  const caller = await requireRole(event, 'admin')
  const query = await getValidated(event, AgentProjectSearchQuery)
  const all = isPlatformAdmin(caller.role)
  const like = query.q ? `%${escapeLikeLiteral(query.q)}%` : null

  return await withRequestRls(event, async (tx) => {
    // why(rbac): a region admin searches only their own region's projects; the same scope the link route enforces on the target.
    const rows = await tx.execute<AgentProjectOption & Record<string, unknown>>(sql`
      SELECT p.id::text AS id, p.code, p.display_name AS name, r.code AS "regionCode"
        FROM project p
        JOIN region r ON r.id = p.region_id
       WHERE ${activeProjectPredicate('p')}
         AND (${all}::boolean OR p.region_id = ${caller.regionId}::uuid)
         AND (${like}::text IS NULL OR p.display_name ILIKE ${like} ESCAPE ${LIKE_ESCAPE} OR p.code ILIKE ${like} ESCAPE ${LIKE_ESCAPE})
       ORDER BY p.display_name, p.code
       LIMIT 20`)
    return { projects: [...rows].map((r) => ({ id: r.id, code: r.code, name: r.name, regionCode: r.regionCode })) }
  })
})
