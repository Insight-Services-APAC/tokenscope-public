import { defineEventHandler, createError, getRouterParam } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireAuth } from '../../../../../auth/rbac'
import { assertProjectScopeOrManager, loadProjectTarget } from '../../../../../auth/project-authority'
import { withRequestRls } from '../../../../../db/request-rls'

interface MemberRow extends Record<string, unknown> {
  teammate_id: string
  email: string
  display_name: string | null
  role: string
  home_cou_id: string | null
  home_cou_name: string | null
  is_cross_cou: boolean
}

export default defineEventHandler(async (event) => {
  await requireAuth(event)
  const id = getRouterParam(event, 'id')
  if (!id || !z.string().uuid().safeParse(id).success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid project id' })
  }

  return await withRequestRls(event, async (tx) => {
    const proj = await loadProjectTarget(tx, id)
    if (!proj) {
      throw createError({ statusCode: 404, statusMessage: 'Project not found' })
    }
    await assertProjectScopeOrManager(event, tx, proj)

    const rows = await tx.execute<MemberRow>(sql`
      SELECT
        t.id::text AS teammate_id,
        t.email,
        t.display_name,
        pa.role,
        home.id::text AS home_cou_id,
        home.display_name AS home_cou_name,
        (home.id IS NOT NULL AND home.id IS DISTINCT FROM p.cost_owning_unit_id) AS is_cross_cou
      FROM project_assignment pa
      JOIN teammate t ON t.id = pa.teammate_id
      JOIN project p ON p.id = pa.project_id
      JOIN org_unit tou ON tou.id = t.org_unit_id
      LEFT JOIN LATERAL (
        SELECT cou.id, cou.display_name
        FROM org_unit cou
        WHERE cou.path @> tou.path
          AND cou.is_cost_owning_unit
          AND cou.region_id = tou.region_id
        ORDER BY nlevel(cou.path) DESC
        LIMIT 1
      ) home ON TRUE
      WHERE pa.project_id = ${id}::uuid AND pa.effective @> now()
      ORDER BY (pa.role = 'manager') DESC, t.display_name NULLS LAST, t.email
    `)

    return {
      members: [...rows].map((r) => ({
        teammate_id: r.teammate_id,
        email: r.email,
        display_name: r.display_name,
        role: r.role,
        home_cou_id: r.home_cou_id,
        home_cou_name: r.home_cou_name,
        is_cross_cou: r.is_cross_cou,
      })),
    }
  })
})
