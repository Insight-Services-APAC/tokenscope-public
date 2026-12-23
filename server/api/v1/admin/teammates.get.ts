import { defineEventHandler } from 'h3'
import { getValidated } from '../../../utils/validated-body'
import { sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole, requireRegionScope } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { LIKE_ESCAPE, escapeLikeLiteral } from '../../../utils/sql-like'
import { HOLDING_UNIT_TYPE } from '../../../../shared/placement/holding-nodes'
import { PLACEMENT_FILTERS, type PlacementFilter } from '../../../../shared/placement/placement-filter'
import { PEOPLE_KIND_FILTERS } from '../../../../shared/people/people-kind'
import { hasSignedInSql, listedPersonSql } from '../../../db/person-facts'
import { billRowsSql } from '../../../usage/spend/billed'

const Query = z.object({
  region: z.string().uuid(),
  limit: z.coerce.number().int().positive().max(200).default(50),
  offset: z.coerce.number().int().nonnegative().default(0),
  q: z.string().max(120).optional(),
  placement: z.enum(PLACEMENT_FILTERS).default('all'),
  uses: z.enum(PEOPLE_KIND_FILTERS).default('all'),
})

interface Row extends Record<string, unknown> {
  id: string
  email: string
  display_name: string | null
  org_unit_code: string
  org_unit_display_name: string
  source: string
  uses_tokenscope: boolean
  is_active: boolean
  on_holding_node: boolean
  department: string | null
  company_name: string | null
  directory_captured_at: string | null
  spend_usd: string | null
  spend_incomplete: boolean
}

function currentMonthWindow(now = new Date()): { startIso: string; endIso: string } {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
  return { startIso: start.toISOString(), endIso: end.toISOString() }
}

function placementClause(placement: PlacementFilter): SQL {
  if (placement === 'unplaced') return sql`AND ou.unit_type = ${HOLDING_UNIT_TYPE}`
  if (placement === 'placed') return sql`AND ou.unit_type <> ${HOLDING_UNIT_TYPE}`
  return sql``
}

export default defineEventHandler(async (event) => {
  await requireRole(event, 'admin')
  const query = await getValidated(event, Query)
  await requireRegionScope(event, query.region)

  const filterClause = query.q
    ? sql`AND (t.display_name ILIKE ${`%${escapeLikeLiteral(query.q)}%`} ESCAPE ${LIKE_ESCAPE} OR t.email ILIKE ${`%${escapeLikeLiteral(query.q)}%`} ESCAPE ${LIKE_ESCAPE})`
    : sql``
  const placementFilter = placementClause(query.placement)
  const kindFilter =
    query.uses === 'signed-in'
      ? sql`AND ${hasSignedInSql(sql`t`)}`
      : query.uses === 'not-signed-in'
        ? sql`AND NOT ${hasSignedInSql(sql`t`)}`
        : sql``
  const window = currentMonthWindow()

  const { rows, total, unfilteredTotal } = await withRequestRls(event, async (tx) => {
    const dataRows = await tx.execute<Row>(sql`
      SELECT t.id::text AS id,
             t.email,
             t.display_name,
             ou.code AS org_unit_code,
             ou.display_name AS org_unit_display_name,
             t.source,
             ${hasSignedInSql(sql`t`)} AS uses_tokenscope,
             t.is_active,
             (ou.unit_type = ${HOLDING_UNIT_TYPE}) AS on_holding_node,
             t.metadata->'directory'->>'department' AS department,
             t.metadata->'directory'->>'companyName' AS company_name,
             t.metadata->'directory'->>'capturedAt' AS directory_captured_at,
             CASE WHEN sp.complete IS FALSE AND COALESCE(sp.usd, 0) = 0 THEN NULL ELSE COALESCE(sp.usd, 0)::numeric(14,6)::text END AS spend_usd,
             (sp.complete IS FALSE) AS spend_incomplete
      FROM teammate t
      JOIN org_unit ou ON ou.id = t.org_unit_id
      LEFT JOIN LATERAL (
        ${billRowsSql({ basis: 'charged', held: 'person', window: { from: window.startIso, to: window.endIso }, scope: { teammateId: sql`t.id` }, groupBy: [] })}
      ) sp ON TRUE
      WHERE t.region_id = ${query.region}::uuid
        AND t.is_active = TRUE
        AND ${listedPersonSql(sql`t`)}
        ${filterClause}
        ${kindFilter}
        ${placementFilter}
      ORDER BY t.display_name NULLS LAST, t.email
      LIMIT ${query.limit} OFFSET ${query.offset}
    `)
    const totalRows = await tx.execute<{ total: string; unfiltered_total: string }>(sql`
      SELECT COUNT(*) FILTER (WHERE TRUE ${placementFilter})::text AS total,
             COUNT(*)::text AS unfiltered_total
      FROM teammate t
      JOIN org_unit ou ON ou.id = t.org_unit_id
      WHERE t.region_id = ${query.region}::uuid
        AND t.is_active = TRUE
        AND ${listedPersonSql(sql`t`)}
        ${filterClause}
        ${kindFilter}
    `)
    const totals = [...totalRows][0]
    return {
      rows: [...dataRows],
      total: Number(totals?.total ?? 0),
      unfilteredTotal: Number(totals?.unfiltered_total ?? 0),
    }
  })

  return {
    // why(invariant): spend_usd is null when OpenAI priced none of it, and spend_incomplete is there only when it lacks a price.
    teammates: rows.map(({ spend_incomplete, ...r }) => (spend_incomplete ? { ...r, spend_incomplete: true as const } : r)),
    total,
    unfiltered_total: unfilteredTotal,
    placement: query.placement,
    uses: query.uses,
    spend_window: { start: window.startIso, end: window.endIso },
    limit: query.limit,
    offset: query.offset,
  }
})
