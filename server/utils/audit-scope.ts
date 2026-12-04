// why(rls): audit_event RLS is admin-broad, so this clause is the region boundary
import { sql, type SQL } from 'drizzle-orm'
import type { Role } from '../../shared/auth/roles'

export function auditRegionScopeClause(session: { role: Role; regionId: string }): SQL {
  if (session.role !== 'admin') return sql``
  return sql`AND (
      EXISTS (
        SELECT 1 FROM teammate ta_scope
        WHERE ta_scope.id = ae.actor_teammate_id
          AND ta_scope.region_id = ${session.regionId}::uuid
      )
      OR (
        ae.subject_kind = 'teammate' AND EXISTS (
          SELECT 1 FROM teammate ts_scope
          WHERE ts_scope.id = ae.subject_id
            AND ts_scope.region_id = ${session.regionId}::uuid
        )
      )
    )`
}
