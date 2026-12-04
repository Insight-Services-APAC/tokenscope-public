import { defineEventHandler } from 'h3'
import { getValidated } from '../../../../utils/validated-body'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole, requireRegionScope } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { ROLES } from '../../../../../shared/auth/roles'
import { LIKE_ESCAPE, escapeLikeLiteral } from '../../../../utils/sql-like'
import { PEOPLE_KIND_FILTERS } from '../../../../../shared/people/people-kind'
import { hasSignedInSql, listedPersonSql } from '../../../../db/person-facts'

const Query = z.object({
  region: z.string().uuid(),
  limit: z.coerce.number().int().positive().max(200).default(25),
  offset: z.coerce.number().int().nonnegative().default(0),
  q: z.string().max(120).optional(),
  role: z.enum(ROLES).optional(),
  uses: z.enum(PEOPLE_KIND_FILTERS).default('all'),
})

interface Row extends Record<string, unknown> {
  id: string
  email: string
  display_name: string | null
  role: string
  region_id: string
  region_name: string
  org_unit_path: string
  org_unit_name: string
  org_unit_id: string
  is_active: boolean
  uses_tokenscope: boolean
  joined_at: string
  last_sync_at: string | null
  last_used_at: string | null
}

export default defineEventHandler(async (event) => {
  await requireRole(event, 'admin')
  const query = await getValidated(event, Query)
  await requireRegionScope(event, query.region)

  const searchClause = query.q
    ? sql`AND (t.display_name ILIKE ${`%${escapeLikeLiteral(query.q)}%`} ESCAPE ${LIKE_ESCAPE} OR t.email ILIKE ${`%${escapeLikeLiteral(query.q)}%`} ESCAPE ${LIKE_ESCAPE})`
    : sql``
  const roleClause = query.role ? sql`AND t.role = ${query.role}` : sql``
  const kindClause =
    query.uses === 'signed-in'
      ? sql`AND ${hasSignedInSql(sql`t`)}`
      : query.uses === 'not-signed-in'
        ? sql`AND NOT ${hasSignedInSql(sql`t`)}`
        : sql``

  const { rows, total, adminCount } = await withRequestRls(event, async (tx) => {
    // why(perf): page the teammates first, then look up each page row's last record in the
    // (teammate_id, ts_event) index, so the lookup never runs for rows the LIMIT drops.
    const dataRows = await tx.execute<Row>(sql`
      WITH page AS (
        SELECT t.id,
               t.email,
               t.display_name,
               t.role,
               t.region_id,
               r.display_name AS region_name,
               ou.path::text AS org_unit_path,
               ou.display_name AS org_unit_name,
               ou.id AS org_unit_id,
               t.is_active,
               ${hasSignedInSql(sql`t`)} AS uses_tokenscope,
               t.joined_at,
               t.last_sync_at
        FROM teammate t
        JOIN org_unit ou ON ou.id = t.org_unit_id
        JOIN region r ON r.id = t.region_id
        WHERE t.region_id = ${query.region}::uuid
          AND ${listedPersonSql(sql`t`)}
          ${searchClause}
          ${roleClause}
          ${kindClause}
        ORDER BY t.display_name NULLS LAST, t.email
        LIMIT ${query.limit} OFFSET ${query.offset}
      )
      SELECT page.id::text AS id,
             page.email,
             page.display_name,
             page.role,
             page.region_id::text AS region_id,
             page.region_name,
             page.org_unit_path,
             page.org_unit_name,
             page.org_unit_id::text AS org_unit_id,
             page.is_active,
             page.uses_tokenscope,
             page.joined_at,
             page.last_sync_at,
             (SELECT to_char(MAX(ar.last_event) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
                FROM usage_session_daily ar
               WHERE ar.teammate_id = page.id) AS last_used_at
      FROM page
      ORDER BY page.display_name NULLS LAST, page.email
    `)

    const totalRows = await tx.execute<{ total: string }>(sql`
      SELECT COUNT(*)::text AS total
      FROM teammate t
      WHERE t.region_id = ${query.region}::uuid
        AND ${listedPersonSql(sql`t`)}
        ${searchClause}
        ${roleClause}
        ${kindClause}
    `)

    const adminCountRows = await tx.execute<{ admin_count: string }>(sql`
      SELECT COUNT(*)::text AS admin_count
      FROM teammate
      WHERE region_id = ${query.region}::uuid AND role = 'admin' AND is_active = TRUE
    `)

    return {
      rows: [...dataRows],
      total: Number([...totalRows][0]?.total ?? 0),
      adminCount: Number([...adminCountRows][0]?.admin_count ?? 0),
    }
  })

  return {
    users: [...rows].map((r) => ({
      id: r.id,
      email: r.email,
      displayName: r.display_name,
      role: r.role,
      regionId: r.region_id,
      regionName: r.region_name,
      orgUnitPath: r.org_unit_path,
      orgUnitName: r.org_unit_name,
      orgUnitId: r.org_unit_id,
      isActive: r.is_active,
      usesTokenscope: r.uses_tokenscope,
      joinedAt: r.joined_at,
      lastSyncAt: r.last_sync_at,
      lastUsedAt: r.last_used_at,
    })),
    total,
    adminCount,
    limit: query.limit,
    offset: query.offset,
  }
})
