import { defineEventHandler, createError } from 'h3'
import { getValidated } from '../../../../../utils/validated-body'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole, requireRegionScope } from '../../../../../auth/rbac'
import { withRequestRls } from '../../../../../db/request-rls'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import {
  defaultUnitManagerClustersSql,
  defaultUnitOccupancyJsonSql,
  isDefaultUnitSql,
  type DefaultUnitOccupancyCounts,
} from '../../../../../db/default-unit-occupancy'
import {
  GOV_DEFAULT_UNIT_WARN_THRESHOLD,
  resolveGovernanceSetting,
} from '../../../../../utils/governance-settings'
import { placementUsableOwnerOidsSql } from '../../../../../reconciliation/unit-owner-eligibility'

const MAX_CLUSTERS = 50

const Query = z.object({
  clusters: z.coerce.number().int().positive().max(MAX_CLUSTERS).default(25),
})

export default defineEventHandler(async (event) => {
  await requireRole(event, 'admin')
  const orgUnitId = requireUuidParam(event, 'id')
  const query = await getValidated(event, Query)

  const unit = await withRequestRls(event, async (tx) => {
    const rows = await tx.execute<{
      id: string
      region_id: string
      code: string
      display_name: string
      is_default: boolean
    }>(sql`
      SELECT ou.id::text AS id, ou.region_id::text AS region_id, ou.code, ou.display_name,
             ${isDefaultUnitSql(sql`ou`)} AS is_default
      FROM org_unit ou WHERE ou.id = ${orgUnitId}::uuid LIMIT 1
    `)
    return [...rows][0] ?? null
  })
  if (!unit) throw createError({ statusCode: 404, statusMessage: 'Org unit not found' })
  await requireRegionScope(event, unit.region_id)
  if (!unit.is_default) {
    const detail =
      'Occupancy is the catch-all report: it counts the people a fallback unit CAUGHT, and its threshold is that unit’s span-of-control dial. Neither means anything on an ordinary Business Unit.'
    throw createError({
      statusCode: 422,
      statusMessage: detail,
      data: {
        type: 'https://tokenscope.example.com/errors/unprocessable',
        title: 'Unprocessable',
        status: 422,
        detail,
      },
    })
  }

  return await withRequestRls(event, async (tx) => {
    const unitIdSql = sql`${orgUnitId}::uuid`
    const countRows = await tx.execute<{ counts: DefaultUnitOccupancyCounts }>(sql`
      SELECT ${defaultUnitOccupancyJsonSql(unitIdSql)} AS counts
    `)
    const counts = [...countRows][0]?.counts ?? {
      occupants: 0,
      direct_reports: 0,
      not_direct_reports: 0,
      manager_unknown: 0,
    }

    const clusterRows = await tx.execute<{
      manager_oid: string | null
      manager_email: string | null
      manager_display_name: string | null
      manager_owns_unit_count: string
      people: string
    }>(defaultUnitManagerClustersSql(unitIdSql, query.clusters + 1))
    const clusterPage = [...clusterRows]
    const clustersTruncated = clusterPage.length > query.clusters
    if (clustersTruncated) clusterPage.length = query.clusters

    const owners = await tx.execute<{
      teammate_id: string
      display_name: string | null
      email: string
      places_through: boolean
    }>(sql`
      SELECT t.id::text AS teammate_id, t.display_name, t.email,
             (t.entra_oid IN ${placementUsableOwnerOidsSql(sql`${orgUnitId}::uuid`)}) AS places_through
      FROM cou_owner co JOIN teammate t ON t.id = co.teammate_id
      WHERE co.org_unit_id = ${orgUnitId}::uuid AND co.revoked_at IS NULL
      ORDER BY t.display_name NULLS LAST
    `)

    const threshold = await resolveGovernanceSetting(
      tx,
      GOV_DEFAULT_UNIT_WARN_THRESHOLD,
      unit.region_id,
    )

    const clusters = clusterPage.map((c) => ({
      manager_oid: c.manager_oid,
      manager_label:
        c.manager_display_name ??
        c.manager_email ??
        (c.manager_oid ? c.manager_oid : 'No manager (top of the chart)'),
      people: Number(c.people),
      manager_owns_unit_count: Number(c.manager_owns_unit_count ?? 0),
    }))

    return {
      org_unit: {
        id: unit.id,
        region_id: unit.region_id,
        code: unit.code,
        display_name: unit.display_name,
        is_default: unit.is_default,
      },
      owners: [...owners],
      threshold,
      occupants: Number(counts.occupants),
      direct_reports: Number(counts.direct_reports),
      not_direct_reports: Number(counts.not_direct_reports),
      manager_unknown: Number(counts.manager_unknown),
      warn: Number(counts.not_direct_reports) > threshold,
      clusters,
      clusters_truncated: clustersTruncated,
    }
  })
})
