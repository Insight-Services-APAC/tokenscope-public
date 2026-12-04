import { defineEventHandler } from 'h3'
import { getValidated } from '../../../utils/validated-body'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole, requireRegionScope } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { resolvesToSingleUnitCount } from '../../../reconciliation/region-derivation'
import {
  defaultUnitOccupancyJsonSql,
  isDefaultUnitSql,
  type DefaultUnitOccupancyCounts,
} from '../../../db/default-unit-occupancy'
import {
  GOV_DEFAULT_UNIT_WARN_THRESHOLD,
  resolveGovernanceSetting,
} from '../../../utils/governance-settings'

const Query = z.object({
  region: z.string().uuid(),
})

interface OwnerRow {
  teammate_id: string
  display_name: string | null
  email: string
  entra_oid: string
  places_count: number
}

interface NodeRow extends Record<string, unknown> {
  id: string
  parent_id: string | null
  path: string
  depth: string
  code: string
  display_name: string
  unit_type: string
  is_cost_owning_unit: boolean
  finance_code: string | null
  teammate_count: string
  project_count: string
  owners: OwnerRow[] | null
  is_default: boolean
  default_occupancy: DefaultUnitOccupancyCounts | null
}

export default defineEventHandler(async (event) => {
  await requireRole(event, 'admin')
  const query = await getValidated(event, Query)
  await requireRegionScope(event, query.region)

  const [rows, ownerUnitCounts, defaultUnitThreshold] = await withRequestRls(event, (tx) =>
    Promise.all([
      tx.execute<NodeRow>(sql`
      SELECT ou.id::text AS id,
             ou.parent_id::text AS parent_id,
             ou.path::text AS path,
             nlevel(ou.path)::text AS depth,
             ou.code,
             ou.display_name,
             ou.unit_type,
             ou.is_cost_owning_unit,
             ou.finance_code,
             COALESCE(tm.cnt, 0)::text AS teammate_count,
             COALESCE(pr.cnt, 0)::text AS project_count,
             own.owners,
             ${isDefaultUnitSql(sql`ou`)} AS is_default,
             CASE WHEN ${isDefaultUnitSql(sql`ou`)}
                  THEN ${defaultUnitOccupancyJsonSql(sql`ou.id`)}
             END AS default_occupancy
      FROM org_unit ou
      LEFT JOIN (
        SELECT org_unit_id, COUNT(*) AS cnt FROM teammate WHERE is_active = TRUE GROUP BY org_unit_id
      ) tm ON tm.org_unit_id = ou.id
      LEFT JOIN (
        SELECT cost_owning_unit_id, COUNT(*) AS cnt FROM project GROUP BY cost_owning_unit_id
      ) pr ON pr.cost_owning_unit_id = ou.id
      LEFT JOIN (
        --
        SELECT co.org_unit_id,
               jsonb_agg(jsonb_build_object(
                 'teammate_id', t.id::text,
                 'display_name', t.display_name,
                 'email', t.email,
                 'entra_oid', t.entra_oid,
                 'places_count', (
                   SELECT COUNT(*) FROM teammate p
                   WHERE p.org_unit_id = co.org_unit_id
                     AND p.is_active = TRUE
                     AND p.metadata->>'placedVia' = 'manager-chain'
                     AND p.metadata->>'placedOwnerOid' = t.entra_oid
                 )
               ) ORDER BY t.display_name NULLS LAST) AS owners
        FROM cou_owner co
        JOIN teammate t ON t.id = co.teammate_id
        WHERE co.revoked_at IS NULL
        GROUP BY co.org_unit_id
      ) own ON own.org_unit_id = ou.id
      WHERE ou.region_id = ${query.region}::uuid
        AND ou.retired_at IS NULL
      ORDER BY ou.path
    `),

      tx
        .execute<{ owner_oid: string; unit_count: string }>(
          sql`SELECT owner_oid, unit_count FROM owner_active_unit_counts()`,
        )
        .then((counts) => new Map([...counts].map((c) => [c.owner_oid, Number(c.unit_count)]))),

      resolveGovernanceSetting(tx, GOV_DEFAULT_UNIT_WARN_THRESHOLD, query.region),
    ]),
  )

  return {
    default_unit_warn_threshold: defaultUnitThreshold,
    nodes: [...rows].map((r) => ({
      id: r.id,
      parent_id: r.parent_id,
      path: r.path,
      depth: Number(r.depth),
      code: r.code,
      display_name: r.display_name,
      unit_type: r.unit_type,
      is_cost_owning_unit: r.is_cost_owning_unit,
      finance_code: r.finance_code,
      teammate_count: Number(r.teammate_count),
      project_count: Number(r.project_count),
      owners: (r.owners ?? []).map((o) => {
        const ownsUnitCount = ownerUnitCounts.get(o.entra_oid) ?? 0
        const resolves = resolvesToSingleUnitCount(ownsUnitCount)
        return {
          teammate_id: o.teammate_id,
          display_name: o.display_name,
          email: o.email,
          placement_status: resolves ? 'resolves' : ownsUnitCount > 0 ? 'ambiguous' : 'inert',
          owns_unit_count: ownsUnitCount,
          places_count: Number(o.places_count ?? 0),
        }
      }),
      is_default: r.is_default === true,
      default_occupancy: r.default_occupancy
        ? {
            occupants: Number(r.default_occupancy.occupants),
            direct_reports: Number(r.default_occupancy.direct_reports),
            not_direct_reports: Number(r.default_occupancy.not_direct_reports),
            manager_unknown: Number(r.default_occupancy.manager_unknown),
            warn: Number(r.default_occupancy.not_direct_reports) > defaultUnitThreshold,
          }
        : null,
    })),
  }
})
