import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { UnitPeopleUsage } from '../../shared/reports/unit-people'
import type { UsageWindow } from './params'
import { peopleAuthorityPredicate, type Caller } from '../assignments/authority'
import { HOLDING_UNIT_TYPE } from '../../shared/placement/holding-nodes'
import { rollupLive } from '../usage/m365-lane'

type Tx = PostgresJsDatabase<Record<string, unknown>>

const num = (v: unknown): number => Number(v ?? 0)

export async function fetchUnitPeopleUsage(
  tx: Tx,
  caller: Caller,
  unitIds: readonly string[],
  window: UsageWindow,
): Promise<Map<string, UnitPeopleUsage>> {
  const out = new Map<string, UnitPeopleUsage>()
  if (unitIds.length === 0) return out
  const ids = sql`ARRAY[${sql.join(
    unitIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}]`
  const from = window.startIso.slice(0, 10)
  const to = window.endIso.slice(0, 10)
  const rows = await tx.execute<{
    unit_id: string
    can_assign: boolean
    total: string
    own_tag: string
    own_default: string
    assigned: string
    not_broken_down: string
    people: number
    signed_in: number
    no_amount: number
  }>(sql`
    WITH units AS (
      SELECT ou.id,
             (ou.retired_at IS NULL AND ou.unit_type <> ${HOLDING_UNIT_TYPE}
              AND ${peopleAuthorityPredicate(caller, 'ou')}) AS can_assign
        FROM org_unit ou
       WHERE ou.id = ANY(${ids})
    ),
    people AS MATERIALIZED (
      SELECT pt.id AS teammate_id, pc.cost_owning_unit_id AS unit_id,
             (pt.signed_in_at IS NOT NULL) AS signed_in
        FROM teammate pt
        JOIN v_org_unit_cost_owner pc ON pc.org_unit_id = pt.org_unit_id
       WHERE pc.cost_owning_unit_id = ANY(${ids})
    ),
    per_person AS (
      SELECT p.unit_id, p.teammate_id, p.signed_in,
             SUM(r.cost_usd) AS usd,
             COALESCE(SUM(r.cost_usd) FILTER (
               WHERE r.basis = 'own-tag' OR (r.basis = 'before-basis' AND r.project_id IS NOT NULL)), 0) AS own_tag,
             COALESCE(SUM(r.cost_usd) FILTER (WHERE r.basis = 'own-default'), 0) AS own_default,
             COALESCE(SUM(r.cost_usd) FILTER (WHERE r.basis = 'assigned'), 0) AS assigned,
             COALESCE(SUM(r.cost_usd) FILTER (
               WHERE r.basis = 'none' OR (r.basis = 'before-basis' AND r.project_id IS NULL)), 0) AS not_broken_down
        FROM people p
        JOIN ${rollupLive} r ON r.teammate_id = p.teammate_id
       WHERE r.day >= ${from}::date AND r.day < ${to}::date
       GROUP BY p.unit_id, p.teammate_id, p.signed_in
    )
    SELECT u.id::text AS unit_id, u.can_assign,
           COALESCE(SUM(pp.usd), 0)::text AS total,
           COALESCE(SUM(pp.own_tag), 0)::text AS own_tag,
           COALESCE(SUM(pp.own_default), 0)::text AS own_default,
           COALESCE(SUM(pp.assigned), 0)::text AS assigned,
           COALESCE(SUM(pp.not_broken_down), 0)::text AS not_broken_down,
           COUNT(pp.teammate_id)::int AS people,
           (COUNT(pp.teammate_id) FILTER (WHERE pp.signed_in))::int AS signed_in,
           (COUNT(pp.teammate_id) FILTER (WHERE pp.usd = 0))::int AS no_amount
      FROM units u
      LEFT JOIN per_person pp ON pp.unit_id = u.id
     GROUP BY u.id, u.can_assign`)
  for (const r of [...rows]) {
    out.set(r.unit_id, {
      totalUsd: num(r.total),
      ownTagUsd: num(r.own_tag),
      ownDefaultUsd: num(r.own_default),
      assignedUsd: num(r.assigned),
      notBrokenDownUsd: num(r.not_broken_down),
      peopleWithUsage: r.people,
      peopleSignedIn: r.signed_in,
      peopleNoAmount: r.no_amount,
      canAssign: r.can_assign === true,
    })
  }
  return out
}
