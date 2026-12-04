// why(rls): org_unit paths are unique only per region, so the region clamp is required or another region subtree leaks.
import { sql, type SQL } from 'drizzle-orm'

export function orgSubtreeIds(
  path: string,
  regionId: string,
  opts: { costOwningOnly?: boolean } = {},
): SQL {
  const costOwning = opts.costOwningOnly ? sql` AND is_cost_owning_unit = TRUE` : sql``
  return sql`SELECT id FROM org_unit WHERE path <@ ${path}::ltree AND region_id = ${regionId}::uuid${costOwning}`
}
