// why(rls): RLS is inert at runtime, so this predicate must be embedded in-query; relying on RLS leaks spend across regions.
import { sql, type SQL } from 'drizzle-orm'
import { HOLDING_UNIT_TYPE } from '../../shared/placement/holding-nodes'

export function orgSubtreeScopePredicate(ref: string): SQL {
  const path = sql.raw(`${ref}.path`)
  const regionId = sql.raw(`${ref}.region_id`)
  // why(rls): the region clamp wraps the path check; org_unit paths are unique only per region, so a flat OR passes another region.
  return sql`(
    current_setting('app.user_role', true) IN ('global-finops', 'platform-admin')
    OR (
      current_setting('app.user_role', true) IN ('developer', 'manager', 'admin', 'finance')
      AND ${regionId} = NULLIF(current_setting('app.user_region_id', true), '')::uuid
      AND (
        current_setting('app.user_role', true) = 'admin'
        OR (${path} <@ current_setting('app.user_org_path', true)::ltree AND ${placedBelowRegionRootPredicate()})
      )
    )
  )`
}

// why(security): a home is genuine only if the unit is not a holding node, not coded default and has a parent; any one test alone fails open.
// why(rbac): pass `home` when judging someone other than the request's caller; the settings read below are the caller's own.
export function placedBelowRegionRootPredicate(home?: { regionId: string; orgPath: string }): SQL {
  return sql`EXISTS (SELECT 1 FROM org_unit self WHERE ${callerHomeUnitMatch('self', home)})`
}

function callerHomeUnitMatch(ref: string, home?: { regionId: string; orgPath: string }): SQL {
  const regionId = sql.raw(`${ref}.region_id`)
  const path = sql.raw(`${ref}.path`)
  const unitType = sql.raw(`${ref}.unit_type`)
  const parentId = sql.raw(`${ref}.parent_id`)
  const code = sql.raw(`${ref}.code`)
  const ofRegion = home ? sql`${home.regionId}::uuid` : sql`NULLIF(current_setting('app.user_region_id', true), '')::uuid`
  const ofPath = home ? sql`${home.orgPath}::ltree` : sql`current_setting('app.user_org_path', true)::ltree`
  return sql`${regionId} = ${ofRegion}
      AND ${path} = ${ofPath}
      AND ${unitType} <> ${HOLDING_UNIT_TYPE}
      AND ${parentId} IS NOT NULL
      AND ${code} <> 'default'`
}

// why(security): no row means no resolved scope; a caller must never fall back to the whole region.
export function callerHomeUnitQuery(): SQL {
  return sql`SELECT home.display_name AS display_name
               FROM org_unit home
              WHERE ${callerHomeUnitMatch('home')}
              ORDER BY home.display_name, home.id
              LIMIT 1`
}

export function managerScopePredicate(
  caller: { role: string; regionId: string },
  effectiveRegionId: string | null,
  regionCol: string,
  subtreeCol: string,
): SQL {
  const rc = sql.raw(regionCol)
  const sc = sql.raw(subtreeCol)
  if (caller.role === 'manager') {
    return sql`(${sc} IN (SELECT id FROM org_unit WHERE path <@ current_setting('app.user_org_path', true)::ltree AND region_id = ${caller.regionId}::uuid) AND ${placedBelowRegionRootPredicate()})`
  }
  if (caller.role === 'admin') {
    return sql`${rc} = ${caller.regionId}::uuid`
  }
  // why(security): only listed roles get a scope; a role added later matches nothing until it is listed here.
  if (UNCLAMPED_SCOPE_ROLES.has(caller.role)) {
    return effectiveRegionId ? sql`${rc} = ${effectiveRegionId}::uuid` : sql`TRUE`
  }
  return sql`FALSE`
}

const UNCLAMPED_SCOPE_ROLES: ReadonlySet<string> = new Set([
  'developer',
  'finance',
  'global-finops',
  'platform-admin',
])
