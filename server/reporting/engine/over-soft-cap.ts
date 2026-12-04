// why(rbac): the scope clamp addresses the roster alias t and is applied at the outer level only; inside the usage sub-select it would capture u silently.
import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import {
  OVER_SOFT_CAP_GROUPS,
  type OverSoftCap,
  type OverSoftCapGroup,
  type OverSoftCapRow,
  type PeoplePageMeta,
} from '#shared/reports/types'
import { endedProjectExpr } from '../../db/project-predicates'
import { baseAllowanceUsd } from '../../utils/base-allowance'
import type { UsageWindow } from '../params'
import {
  TEAMMATE_DRILL_FACTS,
  teammateDrillFacts,
  type TeammateDrillFactRow,
} from '../teammate-drill-facts'
import { scopeSql, type UsageScope } from './scope'
import { EVERY_PERSON, fetchPeoplePage, PEOPLE_FIRST_PAGE, type PeoplePageRequest } from './people-page'
import { rollupLive } from '../../usage/m365-lane'

type Tx = PostgresJsDatabase<Record<string, unknown>>

const num = (v: unknown): number => Number(v ?? 0)

const OVER_CAP = (cap: number) => sql`(unallocated_usd >= ${cap} AND unallocated_usd > 0)`

function personSql(scope: UsageScope, window: UsageWindow): SQL {
  const startDay = window.startIso.slice(0, 10)
  const endDay = window.endIso.slice(0, 10)
  return sql`
    WITH roster AS (
      SELECT t.id AS teammate_id,
             COALESCE(NULLIF(t.display_name, ''), t.email) AS teammate,
             concat_ws(' ', t.display_name, t.email) AS search,
             ${TEAMMATE_DRILL_FACTS}
        FROM teammate t
       WHERE t.is_active = TRUE
         AND ${scopeSql(scope)}
    ),
    usage AS (
      SELECT u.teammate_id,
             COALESCE(SUM(u.cost_usd), 0) AS total_usd,
             COALESCE(SUM(u.cost_usd) FILTER (WHERE u.project_id IS NOT NULL), 0) AS allocated_usd,
             COALESCE(SUM(u.cost_usd) FILTER (
               WHERE u.project_id IS NOT NULL AND u.basis <> 'assigned'), 0) AS tagged_usd,
             COALESCE(SUM(u.cost_usd) FILTER (WHERE u.project_id IS NULL), 0) AS unallocated_usd
        FROM ${rollupLive} u
       WHERE u.teammate_id = ANY(ARRAY(SELECT teammate_id FROM roster))
         AND u.day >= ${startDay}::date AND u.day < ${endDay}::date
       GROUP BY u.teammate_id
    ),
    active_membership AS (
      SELECT pa.teammate_id, COUNT(DISTINCT pj.id) AS projects
        FROM project_assignment pa
        JOIN project pj ON pj.id = pa.project_id
       WHERE pa.teammate_id = ANY(ARRAY(SELECT teammate_id FROM roster))
         AND pa.effective @> now()
         AND NOT ${endedProjectExpr('pj')}
       GROUP BY pa.teammate_id
    )
    SELECT r.teammate_id::text AS key,
           r.teammate AS label,
           r.search,
           COALESCE(us.unallocated_usd, 0) AS usd,
           COALESCE(us.total_usd, 0) AS total_usd,
           COALESCE(us.allocated_usd, 0) AS allocated_usd,
           COALESCE(us.tagged_usd, 0) AS tagged_usd,
           COALESCE(us.unallocated_usd, 0) AS unallocated_usd,
           COALESCE(am.projects, 0) AS projects,
           r.drill_is_active,
           r.drill_is_provisional
      FROM roster r
      LEFT JOIN usage us             ON us.teammate_id = r.teammate_id
      LEFT JOIN active_membership am ON am.teammate_id = r.teammate_id`
}

interface PersonDetail extends TeammateDrillFactRow {
  total_usd: string | number
  allocated_usd: string | number
  tagged_usd: string | number
  unallocated_usd: string | number
  projects: string | number
}

function inGroup(group: OverSoftCapGroup): SQL {
  return group === 'on-projects' ? sql`projects > 0` : sql`projects = 0`
}

function toRow(key: string, label: string | null, d: PersonDetail, softCapUsd: number): OverSoftCapRow {
  const total = num(d.total_usd)
  const tagged = num(d.tagged_usd)
  const unallocated = num(d.unallocated_usd)
  const projects = Number(d.projects)
  return {
    teammateId: key,
    teammate: label ?? key,
    ...teammateDrillFacts(d),
    unallocatedUsd: unallocated,
    capMultiple: softCapUsd > 0 ? unallocated / softCapUsd : null,
    taggedRate: total > 0 ? tagged / total : 0,
    projects,
    group: projects > 0 ? 'on-projects' : 'on-no-project',
  }
}

export async function fetchOverSoftCapGroup(
  tx: Tx,
  scope: UsageScope,
  window: UsageWindow,
  group: OverSoftCapGroup,
  req: PeoplePageRequest,
): Promise<{ rows: OverSoftCapRow[]; people: PeoplePageMeta }> {
  const softCapUsd = await baseAllowanceUsd(tx)
  const page = await fetchPeoplePage(
    tx,
    sql`SELECT * FROM (${personSql(scope, window)}) x WHERE ${OVER_CAP(softCapUsd)} AND ${inGroup(group)}`,
    req,
    { carryRow: true },
  )
  return {
    rows: page.rows.map((r) => toRow(r.key, r.label, r.detail as PersonDetail, softCapUsd)),
    people: page.meta,
  }
}

export async function fetchOverSoftCap(
  tx: Tx,
  scope: UsageScope,
  window: UsageWindow,
  people: PeoplePageRequest = { limit: PEOPLE_FIRST_PAGE, after: null, q: null },
): Promise<OverSoftCap> {
  const softCapUsd = await baseAllowanceUsd(tx)
  const over = OVER_CAP(softCapUsd)
  const [s] = [
    ...(await tx.execute<{
      roster_count: string
      roster_usd: string
      allocated_usd: string
      unallocated_usd: string
      over_count: string
      over_usd: string
      max_unallocated_usd: string
      within_count: string
      within_unallocated_usd: string
      fully_allocated: string
    }>(sql`
      SELECT COUNT(*)::text AS roster_count,
             COALESCE(SUM(total_usd), 0)::text AS roster_usd,
             COALESCE(SUM(allocated_usd), 0)::text AS allocated_usd,
             COALESCE(SUM(unallocated_usd), 0)::text AS unallocated_usd,
             COUNT(*) FILTER (WHERE ${over})::text AS over_count,
             COALESCE(SUM(unallocated_usd) FILTER (WHERE ${over}), 0)::text AS over_usd,
             COALESCE(MAX(unallocated_usd) FILTER (WHERE ${over}), 0)::text AS max_unallocated_usd,
             COUNT(*) FILTER (WHERE NOT ${over})::text AS within_count,
             COALESCE(SUM(unallocated_usd) FILTER (WHERE NOT ${over}), 0)::text AS within_unallocated_usd,
             COUNT(*) FILTER (WHERE NOT ${over} AND total_usd > 0 AND unallocated_usd = 0)::text AS fully_allocated
        FROM (${personSql(scope, window)}) x`)),
  ]

  const [onProjects, onNoProject] =
    people.limit === 'all'
      ? await everyoneByGroup(tx, scope, window, softCapUsd)
      : await Promise.all(OVER_SOFT_CAP_GROUPS.map((g) => fetchOverSoftCapGroup(tx, scope, window, g, people)))
  const listed = [...onProjects!.rows, ...onNoProject!.rows]

  return {
    softCapUsd,
    rosterCount: num(s?.roster_count),
    rosterUsd: num(s?.roster_usd),
    allocatedUsd: num(s?.allocated_usd),
    unallocatedUsd: num(s?.unallocated_usd),
    over: listed,
    overCount: num(s?.over_count),
    overUsd: num(s?.over_usd),
    maxUnallocatedUsd: num(s?.max_unallocated_usd),
    groups: { 'on-projects': onProjects!.people, 'on-no-project': onNoProject!.people },
    withinAllowance: {
      teammates: num(s?.within_count),
      unallocatedUsd: num(s?.within_unallocated_usd),
      fullyAllocated: num(s?.fully_allocated),
    },
  }
}

async function everyoneByGroup(
  tx: Tx,
  scope: UsageScope,
  window: UsageWindow,
  softCapUsd: number,
): Promise<{ rows: OverSoftCapRow[]; people: PeoplePageMeta }[]> {
  const all = await fetchPeoplePage(
    tx,
    sql`SELECT * FROM (${personSql(scope, window)}) x WHERE ${OVER_CAP(softCapUsd)}`,
    EVERY_PERSON,
    { carryRow: true },
  )
  const rows = all.rows.map((r) => toRow(r.key, r.label, r.detail as PersonDetail, softCapUsd))
  return OVER_SOFT_CAP_GROUPS.map((g) => {
    const inGroupRows = rows.filter((r) => r.group === g)
    const totalUsd = inGroupRows.reduce((a, r) => a + r.unallocatedUsd, 0)
    return {
      rows: inGroupRows,
      people: { total: inGroupRows.length, totalUsd, matched: inGroupRows.length, restUsd: 0, nextCursor: null },
    }
  })
}
