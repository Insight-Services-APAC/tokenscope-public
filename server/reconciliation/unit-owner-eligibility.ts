import { sql, type SQL } from 'drizzle-orm'
import { UNAMBIGUOUS_OWNER_UNIT_COUNT } from './region-derivation'

export function eligibleUnitOwnerPredicate(couOwner: SQL, owner: SQL, unit: SQL): SQL {
  return sql`(
    ${couOwner}.revoked_at IS NULL
    AND ${owner}.entra_oid NOT LIKE 'bill:%'
    AND ${owner}.entra_oid NOT LIKE 'provisional:%'
    AND ${unit}.is_cost_owning_unit
    AND ${unit}.retired_at IS NULL
  )`
}

export function placementUsableOwnerOidsSql(unitId: SQL): SQL {
  return sql`(
    SELECT o.entra_oid
    FROM cou_owner co
    JOIN teammate o ON o.id = co.teammate_id
    JOIN org_unit ou ON ou.id = co.org_unit_id
    -- why(rls): SECURITY DEFINER count, so an owner's second unit in a region the caller cannot read still makes them ambiguous.
    JOIN owner_active_unit_counts() c ON c.owner_oid = o.entra_oid
    WHERE co.org_unit_id = ${unitId}
      AND ${eligibleUnitOwnerPredicate(sql`co`, sql`o`, sql`ou`)}
      AND c.unit_count = ${UNAMBIGUOUS_OWNER_UNIT_COUNT}
  )`
}
