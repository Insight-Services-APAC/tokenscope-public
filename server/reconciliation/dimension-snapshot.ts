import { sql, type SQL } from 'drizzle-orm'

export const DIMENSION_SOURCE_INGEST_SNAPSHOT = 'ingest-snapshot'

export const DIMENSION_SOURCE_LEGACY_CURRENT_PLACEMENT = 'legacy-current-placement'

export interface TeammateDimensionSnapshotSql {
  regionId: SQL
  orgUnitId: SQL
  costOwningUnitId: SQL
}

export function teammateDimensionSnapshotSql(teammateIdSql: SQL): TeammateDimensionSnapshotSql {
  return {
    regionId: sql`(SELECT t.region_id FROM teammate t WHERE t.id = ${teammateIdSql})`,
    orgUnitId: sql`(SELECT t.org_unit_id FROM teammate t WHERE t.id = ${teammateIdSql})`,
    costOwningUnitId: sql`(
      SELECT anc.id
      FROM teammate home_t
      JOIN org_unit home ON home.id = home_t.org_unit_id
      JOIN org_unit anc ON home.path <@ anc.path AND anc.region_id = home.region_id
      WHERE home_t.id = ${teammateIdSql} AND anc.is_cost_owning_unit AND anc.retired_at IS NULL
      ORDER BY nlevel(anc.path) DESC LIMIT 1
    )`,
  }
}
