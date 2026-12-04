import { sql, type SQL } from 'drizzle-orm'
import { placementUsableOwnerOidsSql } from '../reconciliation/unit-owner-eligibility'

export const DEFAULT_UNIT_CODE = 'default'

export function isDefaultUnitSql(alias: SQL): SQL {
  return sql`(${alias}.parent_id IS NULL AND ${alias}.code = ${DEFAULT_UNIT_CODE})`
}

function managerIsOwnerOfSql(teammate: SQL, unitId: SQL): SQL {
  return sql`(${teammate}.metadata->'directory'->>'managerOid' IN ${placementUsableOwnerOidsSql(unitId)})`
}

function managerCapturedSql(teammate: SQL): SQL {
  return sql`(${teammate}.metadata->'directory' ? 'managerOid')`
}

export function defaultUnitOccupancyJsonSql(unitId: SQL): SQL {
  const t = sql`t`
  const captured = managerCapturedSql(t)
  const isOwnersReport = managerIsOwnerOfSql(t, unitId)
  return sql`(
    SELECT jsonb_build_object(
      'occupants',          COUNT(*),
      'direct_reports',     COUNT(*) FILTER (WHERE ${captured} AND ${isOwnersReport}),
      'not_direct_reports', COUNT(*) FILTER (WHERE ${captured} AND NOT ${isOwnersReport}),
      'manager_unknown',    COUNT(*) FILTER (WHERE NOT ${captured})
    )
    FROM teammate t
    WHERE t.org_unit_id = ${unitId} AND t.is_active = TRUE
  )`
}

export interface DefaultUnitOccupancyCounts {
  occupants: number
  direct_reports: number
  not_direct_reports: number
  manager_unknown: number
}

// why(rls): the manager's unit count comes from owner_active_unit_counts() because a second owned unit may sit in a region this caller cannot read.
export function defaultUnitManagerClustersSql(unitId: SQL, limit: number): SQL {
  const t = sql`t`
  return sql`
    SELECT t.metadata->'directory'->>'managerOid' AS manager_oid,
           MAX(t.metadata->'directory'->>'managerEmail') AS manager_email,
           MAX(m.display_name) AS manager_display_name,
           COALESCE(MAX(c.unit_count), 0)::text AS manager_owns_unit_count,
           COUNT(*)::text AS people
    FROM teammate t
    LEFT JOIN teammate m ON m.entra_oid = t.metadata->'directory'->>'managerOid'
    LEFT JOIN owner_active_unit_counts() c ON c.owner_oid = t.metadata->'directory'->>'managerOid'
    WHERE t.org_unit_id = ${unitId}
      AND t.is_active = TRUE
      AND ${managerCapturedSql(t)}
      AND NOT ${managerIsOwnerOfSql(t, unitId)}
    GROUP BY t.metadata->'directory'->>'managerOid'
    ORDER BY COUNT(*) DESC, 1
    LIMIT ${limit}
  `
}
