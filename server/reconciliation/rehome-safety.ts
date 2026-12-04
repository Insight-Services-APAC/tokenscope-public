import { sql, type SQL } from 'drizzle-orm'

// why(security): Do not widen: a live session needs the admin revoke cascade when a region move changes its RLS scope.
export function rehomeSafePredicate(alias: SQL): SQL {
  return sql`(
    ${alias}.entra_oid LIKE 'bill:%'
    AND NOT EXISTS (
      SELECT 1 FROM instance_attestation ia
      WHERE ia.teammate_id = ${alias}.id AND ia.ts_actual_end IS NULL
    )
    AND NOT EXISTS (
      SELECT 1 FROM oauth_token o
      WHERE o.teammate_id = ${alias}.id AND o.revoked_at IS NULL
    )
  )`
}
