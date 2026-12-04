import { sql, type SQL } from 'drizzle-orm'
import { placedBelowRegionRootPredicate } from './org-subtree-scope'

// why(rls): RLS does not run for the app connection, so every allocation handler must embed this predicate; the region clamp wraps the ownership check. These handlers are the project allocation family: a platform admin sees project rows only, never the company, tool or Business Unit budget rows of the AI budget.
export function allocationScopePredicate(tableRef: string): SQL {
  const scopeId = sql.raw(`${tableRef}.scope_id`)
  const scopeType = sql.raw(`${tableRef}.scope_type`)
  return sql`(
    (current_setting('app.user_role', true) = 'global-finops' AND ${scopeType} = 'project')
    OR EXISTS (
      SELECT 1
      FROM project p
      JOIN org_unit cou ON cou.id = p.cost_owning_unit_id
      WHERE p.id = ${scopeId}
        AND ${scopeType} = 'project'
        AND p.region_id = NULLIF(current_setting('app.user_region_id', true), '')::uuid
        AND (
          current_setting('app.user_role', true) = 'admin'
          OR (cou.path <@ current_setting('app.user_org_path', true)::ltree AND ${placedBelowRegionRootPredicate()})
        )
    )
  )`
}
