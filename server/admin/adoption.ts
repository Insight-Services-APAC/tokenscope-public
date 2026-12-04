import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import type { AdoptionByUnit, OverviewScope } from '../../shared/admin/overview'
import type { ServerClock } from '../../shared/reports/clock'
import { listedPersonSql } from '../db/person-facts'

type Db = PostgresJsDatabase<typeof schema>

export const NO_BUSINESS_UNIT = 'No Business Unit'

// why(invariant): the person set is the Overview's Teammates fact (active, listed, the viewer's region), so the rows add up to it; a person whose unit has no cost-owning ancestor, or who has no unit, lands in the "No Business Unit" row. Each later count is an EXISTS over that set, so the funnel never widens. The region is written in the SQL because RLS does not run for this connection.
export async function loadAdoptionByUnit(db: Db, scope: OverviewScope, clock: ServerClock): Promise<AdoptionByUnit> {
  const monthStart = `${clock.today.slice(0, 7)}-01`
  const usable = monthStart <= clock.settledThrough
  const usage = (extra: ReturnType<typeof sql>) => usable
    ? sql`EXISTS (
        SELECT 1 FROM v_usage_rollup_current u
        WHERE u.teammate_id = t.id
          AND u.day >= ${monthStart}::date AND u.day <= ${clock.settledThrough}::date
          AND u.identity_state IS DISTINCT FROM 'provisional'
          ${extra})`
    : sql`FALSE`
  const rows = await db.execute<{
    unit_id: string | null
    name: string | null
    people: number
    device: number
    used_ai: number
    tagged: number
  }>(sql`
    SELECT co.cost_owning_unit_id AS unit_id,
           MAX(co.cost_owning_unit_name) AS name,
           COUNT(*)::int AS people,
           COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM instance_attestation ia WHERE ia.teammate_id = t.id))::int AS device,
           COUNT(*) FILTER (WHERE ${usage(sql``)})::int AS used_ai,
           COUNT(*) FILTER (WHERE ${usage(sql`AND u.project_id IS NOT NULL`)})::int AS tagged
    FROM teammate t
    LEFT JOIN v_org_unit_cost_owner co ON co.org_unit_id = t.org_unit_id
    WHERE t.is_active = TRUE AND ${listedPersonSql(sql`t`)}
      ${scope.regionId ? sql`AND t.region_id = ${scope.regionId}::uuid` : sql``}
    GROUP BY co.cost_owning_unit_id`)
  const all = [...rows].map((r) => ({
    unitId: r.unit_id,
    name: r.name ?? NO_BUSINESS_UNIT,
    people: r.people,
    device: r.device,
    usedAi: usable ? r.used_ai : null,
    tagged: usable ? r.tagged : null,
  }))
  const named = all
    .filter((r) => r.unitId !== null)
    .sort((a, b) => b.people - a.people || a.name.localeCompare(b.name, 'en') || String(a.unitId).localeCompare(String(b.unitId)))
  const none = all.filter((r) => r.unitId === null && r.people > 0)
  return { through: usable ? clock.settledThrough : null, units: [...named, ...none] }
}
