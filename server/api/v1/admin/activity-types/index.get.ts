import { defineEventHandler } from 'h3'
import { getValidated } from '../../../../utils/validated-body'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole, requireRegionScope } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'

const Query = z.object({
  region_id: z.string().uuid().optional(),
})

interface Row extends Record<string, unknown> {
  id: string
  region_id: string | null
  label: string
  is_standard: boolean
  sort_order: number
  is_active: boolean
  part: string | null
  scope: 'global' | 'region'
}

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  const query = await getValidated(event, Query)

  // why(rbac): a region admin is forced to their own region so a stray query param cannot widen the view.
  const isRegionBoundAdmin = caller.role === 'admin'
  const regionId = isRegionBoundAdmin
    ? caller.regionId
    : (query.region_id ?? caller.regionId)

  await requireRegionScope(event, regionId)

  const rows = await withRequestRls(event, async (tx) =>
    tx.execute<Row>(sql`
      SELECT id::text AS id,
             region_id::text AS region_id,
             label,
             is_standard,
             sort_order,
             is_active,
             part,
             CASE WHEN region_id IS NULL THEN 'global' ELSE 'region' END AS scope
        FROM activity_type
       WHERE region_id IS NULL OR region_id = ${regionId}::uuid
       ORDER BY (region_id IS NOT NULL), sort_order, lower(label)
    `),
  )

  return {
    region_id: regionId,
    activity_types: [...rows].map((r) => ({
      id: r.id,
      region_id: r.region_id,
      label: r.label,
      is_standard: r.is_standard,
      sort_order: Number(r.sort_order),
      is_active: r.is_active,
      part: r.part,
      scope: r.scope,
    })),
  }
})
