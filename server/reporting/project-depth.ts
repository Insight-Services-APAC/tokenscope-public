import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { Session } from '../utils/auth'
import type { ReportScopeGrants } from '../../shared/auth/report-visibility'
import { namedContributionRow, teammateDrillAdmission } from '../../shared/auth/report-visibility'
import { orgSubtreeScopePredicate } from '../auth/org-subtree-scope'
import { costCentreScopeOpts } from '../auth/report-scope'
import { oneProjectRowsSql, type ProjectAssignedSpend } from '../usage/complete-spend'
import { scopeSql, type UsageScope } from './engine/scope'
import { TEAMMATE_DRILL_FACTS, teammateDrillFacts } from './teammate-drill-facts'
import type { UsageWindow } from './params'
import { liveOf, rowLeavesOutPriceSql } from '../usage/m365-lane'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface ProjectRef {
  id: string
  code: string
  displayName: string
  regionId: string
}

export interface ProjectReportsAdmission {
  project: ProjectRef
  peopleScope: SQL | null
  key: string
}

// why(security): the cache key carries the roots of the viewer's people scope, so a revoked scope is never served from cache.
async function ownershipRootFingerprint(tx: Tx): Promise<string> {
  const rows = await tx.execute<{ fp: string }>(sql`
    SELECT owned.id::text || ':' || owned.path::text || ':' || owned.region_id::text AS fp
      FROM cou_owner co
      JOIN org_unit owned ON owned.id = co.org_unit_id
     WHERE co.teammate_id = NULLIF(current_setting('app.user_teammate_id', true), '')::uuid
       AND co.revoked_at IS NULL AND owned.is_cost_owning_unit
     ORDER BY 1`)
  return [...rows].map((r) => r.fp).join(',')
}

// why(security): missing, out-of-scope and ungranted projects share one 403, so project codes are no existence oracle.
function forbid(): never {
  throw createError({
    statusCode: 403,
    statusMessage: 'Forbidden',
    data: {
      type: 'https://tokenscope.example.com/errors/forbidden',
      title: 'Forbidden',
      status: 403,
      detail: 'This project is not in a scope your role grants.',
    },
  })
}

// why(security): ownerOnly drops the subtree arm; for an org-wide role the GUC predicate is always TRUE and would admit any project.
export function viewerPeopleScope(
  grants: ReportScopeGrants,
  alias: string,
  opts?: { ownerOnly?: boolean },
): SQL | null {
  if (grants.project === 'region-wide' || grants.costCentre === 'all') return null
  const ownerArm = sql`EXISTS (
      SELECT 1 FROM cou_owner co
      JOIN org_unit owned ON owned.id = co.org_unit_id
      WHERE co.teammate_id = NULLIF(current_setting('app.user_teammate_id', true), '')::uuid
        AND co.revoked_at IS NULL AND owned.is_cost_owning_unit
        AND ${sql.raw(`${alias}.path`)} <@ owned.path
        AND ${sql.raw(`${alias}.region_id`)} = owned.region_id
    )`
  if (opts?.ownerOnly) return sql`(${ownerArm})`
  return sql`(
    ${orgSubtreeScopePredicate(alias)}
    OR ${ownerArm}
  )`
}

export async function resolveProjectReportsAdmission(
  tx: Tx,
  session: Session,
  grants: ReportScopeGrants,
  code: string,
): Promise<ProjectReportsAdmission> {
  if (grants.project !== 'region-wide' && grants.project !== 'member-in-scope') forbid()
  const { ownerOnly } = costCentreScopeOpts(session, grants)
  const peopleScope = viewerPeopleScope(grants, 'ou', { ownerOnly })

  const memberClause =
    peopleScope == null
      ? sql`TRUE`
      : sql`EXISTS (
          SELECT 1 FROM project_assignment pa
          JOIN teammate t ON t.id = pa.teammate_id
          JOIN org_unit ou ON ou.id = t.org_unit_id
          WHERE pa.project_id = p.id AND pa.effective @> now()
            AND ${peopleScope}
        )`

  const rows = await tx.execute<{
    id: string
    code: string
    display_name: string
    region_id: string
  }>(sql`
    SELECT p.id::text AS id, p.code, p.display_name, p.region_id::text AS region_id
      FROM project p
     WHERE p.code = ${code} AND ${memberClause}
     LIMIT 1`)
  const p = [...rows][0]
  if (!p) forbid()
  const roots =
    peopleScope == null
      ? 'all'
      : `${ownerOnly ? 'owner' : 'scoped'}:${await ownershipRootFingerprint(tx)}`
  return {
    project: { id: p!.id, code: p!.code, displayName: p!.display_name, regionId: p!.region_id },
    peopleScope,
    key: `project:${p!.id}|people:${roots}`,
  }
}

export interface ProjectContributionRow {
  teammateId: string
  displayName: string
  usd: number
  isActive: boolean
  canDrill: boolean
  unpriced?: boolean
}

export interface ProjectContribution {
  named: ProjectContributionRow[]
  remainder: { members: number; usd: number; unpriced?: boolean }
  assigned: { people: number; usd: number; unpriced?: boolean }
  totalUsd: number
}

export async function fetchProjectContribution(
  tx: Tx,
  admission: ProjectReportsAdmission,
  win: UsageWindow,
  viewer: {
    grants: ReportScopeGrants
    teammateId: string
    drill: { scope: UsageScope; token: string } | null
  },
): Promise<ProjectContribution & { assignedByAssignment: ProjectAssignedSpend[] }> {
  const inScopeExpr = projectPeopleScopeExpr(admission)
  const src = oneProjectRowsSql(admission.project.id, win, 'rollup')

  const rows = await tx.execute<
    ProjectContributorRow & {
      kind: 'person' | 'assigned' | 'assigned-all'
      assignment_id: string | null
      people: number | null
      tokens: string | null
      last_event: string | null
    }
  >(sql`
    WITH cell AS MATERIALIZED (
      SELECT u.teammate_id,
             (u.basis = 'assigned') AS assigned,
             CASE WHEN u.basis = 'assigned' THEN u.assignment_id END AS assignment_id,
             COALESCE(SUM(u.cost_usd), 0) AS usd,
             COALESCE(SUM(u.tokens), 0) AS tokens,
             MAX(u.ts_event) AS last_event,
             bool_or(${rowLeavesOutPriceSql()}) AS unpriced
        FROM ${src.rows} u
       WHERE ${src.where}
       GROUP BY u.teammate_id, 2, 3
    )
    SELECT 'person' AS kind,
           c.teammate_id::text AS teammate_id,
           COALESCE(NULLIF(t.display_name, ''), t.email) AS label,
           c.usd::text AS usd,
           ${TEAMMATE_DRILL_FACTS},
           ${inScopeExpr} AS in_scope,
           NULL::text AS assignment_id, NULL::int AS people,
           NULL::text AS tokens, NULL::text AS last_event, c.unpriced,
           c.usd AS sort_usd
      FROM cell c
      JOIN teammate t ON t.id = c.teammate_id
     WHERE NOT c.assigned
    UNION ALL
    SELECT 'assigned', NULL, NULL, SUM(c.usd)::text, NULL, NULL, FALSE,
           c.assignment_id::text, COUNT(DISTINCT c.teammate_id)::int,
           SUM(c.tokens)::text, MAX(c.last_event)::text, bool_or(c.unpriced), SUM(c.usd)
      FROM cell c
     WHERE c.assigned
     GROUP BY c.assignment_id
    UNION ALL
    SELECT 'assigned-all', NULL, NULL, COALESCE(SUM(c.usd), 0)::text, NULL, NULL, FALSE,
           NULL, COUNT(DISTINCT c.teammate_id)::int, NULL, NULL, bool_or(c.unpriced), 0
      FROM cell c
     WHERE c.assigned
     ORDER BY kind DESC, sort_usd DESC, label ASC, assignment_id`)

  const contributors: ProjectContributorRow[] = []
  const byAssignment: ProjectAssignedSpend[] = []
  const assigned: ProjectContribution['assigned'] = { people: 0, usd: 0 }
  for (const r of [...rows]) {
    if (r.kind === 'person') contributors.push(r)
    else if (r.kind === 'assigned-all') {
      assigned.people = Number(r.people ?? 0)
      assigned.usd = Number(r.usd)
      if (r.unpriced) assigned.unpriced = true
    } else
      byAssignment.push({
        assignmentId: r.assignment_id ?? '',
        people: Number(r.people ?? 0),
        costUsd: Number(r.usd),
        tokens: Number(r.tokens ?? 0),
        lastEvent: r.last_event,
        ...(r.unpriced ? { unpriced: true } : {}),
      })
  }

  const split = await splitProjectContribution(tx, contributors, win, viewer)
  return { ...split, assigned, assignedByAssignment: byAssignment, totalUsd: split.totalUsd + assigned.usd }
}

export interface ProjectContributorRow extends Record<string, unknown> {
  teammate_id: string
  label: string
  usd: string
  unpriced?: boolean | null
  drill_is_active: boolean | null
  drill_is_provisional: boolean | null
  in_scope: boolean
}

export function projectPeopleScopeExpr(admission: ProjectReportsAdmission): SQL {
  return admission.peopleScope == null
    ? sql`TRUE`
    : sql`EXISTS (
        SELECT 1 FROM org_unit ou
        WHERE ou.id = t.org_unit_id AND ${admission.peopleScope}
      )`
}

export async function splitProjectContribution(
  tx: Tx,
  all: ProjectContributorRow[],
  win: UsageWindow,
  viewer: {
    grants: ReportScopeGrants
    teammateId: string
    drill: { scope: UsageScope; token: string } | null
  },
): Promise<ProjectContribution> {

  const drillable = new Set<string>()
  if (viewer.drill && all.length > 0) {
    const ids = sql.join(
      all.map((r) => sql`${r.teammate_id}::uuid`),
      sql`, `,
    )
    const hits = await tx.execute<{ teammate_id: string }>(sql`
      SELECT DISTINCT u.teammate_id::text AS teammate_id
        FROM ${liveOf('v_resolved_usage_current')} u
       WHERE u.teammate_id IN (${ids})
         AND ${scopeSql(viewer.drill.scope)}
         AND u.ts_event >= ${win.startIso}::timestamptz
         AND u.ts_event <  ${win.endIso}::timestamptz`)
    for (const h of [...hits]) drillable.add(h.teammate_id)
  }

  const named: ProjectContributionRow[] = []
  let remainderUsd = 0
  let remainderMembers = 0
  let remainderUnpriced = false
  let totalUsd = 0

  for (const r of all) {
    const usd = Number(r.usd)
    totalUsd += usd
    const facts = teammateDrillFacts(r)
    const name =
      // why(security): an unconfirmed claimed identity is never a published name; it folds into the remainder.
      !facts.isProvisional &&
      namedContributionRow(
        { grants: viewer.grants },
        { id: r.teammate_id, inPeopleScope: r.in_scope === true, isSelf: r.teammate_id === viewer.teammateId },
        { viewerIsMember: false },
      )
    if (name) {
      const decision = teammateDrillAdmission(
        { grants: viewer.grants },
        {
          id: r.teammate_id,
          hasInScopeWindowRow: drillable.has(r.teammate_id),
          isActive: facts.isActive,
          isProvisional: facts.isProvisional,
        },
        { src: viewer.drill?.token ?? null, held: viewer.drill != null },
        {
          from: win.startIso.slice(0, 10),
          to: new Date(Date.parse(win.endIso) - 86_400_000).toISOString().slice(0, 10),
        },
      )
      named.push({
        teammateId: r.teammate_id,
        displayName: r.label,
        usd,
        isActive: facts.isActive,
        canDrill: decision.admit,
        ...(r.unpriced ? { unpriced: true } : {}),
      })
    } else {
      remainderUsd += usd
      remainderMembers += 1
      if (r.unpriced) remainderUnpriced = true
    }
  }

  return {
    named,
    remainder: { members: remainderMembers, usd: remainderUsd, ...(remainderUnpriced ? { unpriced: true } : {}) },
    assigned: { people: 0, usd: 0 },
    totalUsd,
  }
}

export function projectRemainderLabel(members: number): string {
  return `${members} member${members === 1 ? '' : 's'} outside your scope`
}
