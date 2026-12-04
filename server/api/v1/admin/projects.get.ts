import { createError, defineEventHandler } from 'h3'
import { getValidated } from '../../../utils/validated-body'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole, requireRegionScope } from '../../../auth/rbac'
import { isPlatformAdmin } from '../../../../shared/auth/roles'
import { withRequestRls } from '../../../db/request-rls'
import { activeProjectPredicate, endedProjectExpr, projectWithoutLiveBudgetPredicate } from '../../../db/project-predicates'
import { LIKE_ESCAPE, escapeLikeLiteral } from '../../../utils/sql-like'
import { ADMIN_LIST_SEARCH_MAX } from '../../../../shared/schemas/admin-list-search'

const Query = z.object({
  region: z.union([z.string().uuid(), z.literal('all')]),
  limit: z.coerce.number().int().positive().max(200).default(50),
  offset: z.coerce.number().int().nonnegative().default(0),
  q: z.string().trim().max(ADMIN_LIST_SEARCH_MAX).optional(),
  status: z.enum(['active', 'ended']).optional(),
  budget: z.enum(['none']).optional(),
})

interface Row extends Record<string, unknown> {
  id: string
  code: string
  display_name: string
  type: string
  wbs_code: string | null
  cou_display_name: string
  is_onboarded: boolean
  repo_count: string
  end_date: string | null
  ended: boolean
  region_id: string
  region_name: string
  client_facing_name: string | null
  cost_owning_unit_id: string
  is_authorised: boolean
  deletable: boolean
  has_spend: boolean
  member_count: string
  has_budget: boolean
  allocation_id: string | null
}

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  const query = await getValidated(event, Query)
  // why(rbac): only an Admin of all regions may list every region at once; anyone else names their own region.
  if (query.region === 'all') {
    if (!isPlatformAdmin(caller.role)) {
      throw createError({ statusCode: 403, statusMessage: 'Forbidden', data: { type: 'https://tokenscope.example.com/errors/forbidden', title: 'Forbidden', status: 403, detail: 'Only an Admin of all regions can list every region.' } })
    }
  } else {
    await requireRegionScope(event, query.region)
  }
  const inRegion = query.region === 'all' ? sql`TRUE` : sql`p.region_id = ${query.region}::uuid`

  const like = query.q ? `%${escapeLikeLiteral(query.q)}%` : null
  const filters = sql.join(
    [
      like
        ? sql`AND (p.code ILIKE ${like} ESCAPE ${LIKE_ESCAPE} OR p.display_name ILIKE ${like} ESCAPE ${LIKE_ESCAPE})`
        : sql``,
      query.status === 'active' ? sql`AND ${activeProjectPredicate('p')}` : sql``,
      query.status === 'ended' ? sql`AND ${endedProjectExpr('p')}` : sql``,
      query.budget === 'none'
        ? sql`AND ${projectWithoutLiveBudgetPredicate('p')}`
        : sql``,
    ],
    sql` `,
  )

  const { rows, total } = await withRequestRls(event, async (tx) => {
    const dataRows = await tx.execute<Row>(sql`
      SELECT p.id::text AS id,
             p.code,
             p.display_name,
             p.type,
             p.region_id::text AS region_id,
             p.client_facing_name,
             p.cost_owning_unit_id::text AS cost_owning_unit_id,
             p.is_authorised,
             rg.display_name AS region_name,
             p.wbs_code,
             ou.display_name AS cou_display_name,
             p.is_onboarded,
             p.end_date::text AS end_date,
             ${endedProjectExpr('p')} AS ended,
             COALESCE((SELECT COUNT(*) FROM repo_project_map WHERE project_id = p.id), 0)::text AS repo_count,
             (NOT EXISTS (SELECT 1 FROM attribution_record WHERE project_id = p.id)
              AND NOT EXISTS (SELECT 1 FROM repo_project_map WHERE project_id = p.id)) AS deletable,
             EXISTS (SELECT 1 FROM attribution_record WHERE project_id = p.id) AS has_spend,
             (SELECT COUNT(*) FROM project_assignment WHERE project_id = p.id)::text AS member_count,
             EXISTS (SELECT 1 FROM allocation WHERE scope_type = 'project' AND scope_id = p.id) AS has_budget,
             (SELECT al.id::text FROM allocation al
               WHERE al.scope_type = 'project' AND al.scope_id = p.id
                 AND al.allocation_kind = 'baseline' AND al.teammate_id IS NULL
               ORDER BY lower(al.effective) DESC LIMIT 1) AS allocation_id
      FROM project p
      JOIN org_unit ou ON ou.id = p.cost_owning_unit_id
      JOIN region rg ON rg.id = p.region_id
      WHERE ${inRegion}
        ${filters}
      ORDER BY p.code
      LIMIT ${query.limit} OFFSET ${query.offset}
    `)
    const totalRows = await tx.execute<{ total: string }>(sql`
      SELECT COUNT(*)::text AS total
      FROM project p
      WHERE ${inRegion}
        ${filters}
    `)
    return { rows: [...dataRows], total: Number([...totalRows][0]?.total ?? 0) }
  })

  return {
    projects: rows.map((r) => ({
      ...r,
      repo_count: Number(r.repo_count),
      member_count: Number(r.member_count),
    })),
    total,
    limit: query.limit,
    offset: query.offset,
  }
})
