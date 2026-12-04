// why(rbac): the unit ids are the viewer's visible Business Units, written into the SQL; a unit outside them is never read, and a project's own total is used only as a ratio against its budget.
// why(perf): one aggregate statement for the page and its totals (windowed over every unit), so the cost does not grow with the number of units shown.
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { shiftUtcDay, type ServerClock } from '../../shared/reports/clock'
import { M365_COPILOT_TOOL } from '../../shared/usage/microsoft-surface'
import { assignUnitPeopleHref } from '../../shared/reports/unit-people'
import {
  ASK_PROJECTS_MAX,
  BACKING_PAGE,
  NOTHING_LARGE_SHARE,
  NOTHING_LARGE_USD,
  plural,
  usd0,
  type BackingFix,
  type BackingProject,
  type BackingUnit,
  type UnitBacking,
} from '../../shared/ai-budget/unit-opening'
import { rollupLive } from '../usage/m365-lane'
import { periodRange } from './budget-reader'
import { visibleProjectIds } from './unit-actions'
import type { Session } from '../utils/auth'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface BackingScopeUnit {
  id: string
  regionId: string
  regionCode: string
}

interface Row {
  unit_id: string
  name: string
  region_code: string
  total: string
  covered: string
  above: string
  nobudget: string
  untagged: string
  unassigned: string
  notbroken: string
  untagged_people: number
  unassigned_people: number
  notbroken_people: number
  nb_projects: number
  nb_ids: string[]
  nb_led_usd: string
  all_total: string
  all_unbacked: string
  n_units: number
}

const round2 = (n: number): number => Math.round(n * 100) / 100

// why(invariant): every row of spend lands in exactly one of five kinds, so they add up to the unit's spend: no project and not provider-reported is untagged; provider-reported with no project is assigned-by-a-manager work when the person has signed in, and not broken down yet when they have not.
// why(invariant): spend counts to the last settled day of this month; the three money states of a project are split in proportion when a project is over: the part up to its budget is covered, the rest is above it.
async function readBacking(tx: Tx, a: { unitIds: string[]; from: string; to: string; range: string; limit: number; offset: number }): Promise<Row[]> {
  const rows = await tx.execute<Row & Record<string, unknown>>(sql`
    WITH people AS MATERIALIZED (
      SELECT t.id AS teammate_id, c.cost_owning_unit_id AS unit_id, (t.signed_in_at IS NOT NULL) AS signed_in
        FROM teammate t JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id
       WHERE c.cost_owning_unit_id = ANY(${sql.param(a.unitIds)}::uuid[])
    ), per AS MATERIALIZED (
      SELECT p.unit_id, p.teammate_id, p.signed_in, r.project_id, (r.usage_provenance = 'provider-usage') AS prov, SUM(r.cost_usd) AS usd
        FROM people p JOIN ${rollupLive} r ON r.teammate_id = p.teammate_id
       WHERE r.day >= ${a.from}::date AND r.day < ${a.to}::date AND r.tool <> ${M365_COPILOT_TOOL}
       GROUP BY p.unit_id, p.teammate_id, p.signed_in, r.project_id, (r.usage_provenance = 'provider-usage')
      HAVING SUM(r.cost_usd) > 0
    ), touched AS MATERIALIZED (
      SELECT DISTINCT project_id FROM per WHERE project_id IS NOT NULL
    ), tot AS (
      SELECT r.project_id, SUM(r.cost_usd) AS usd
        FROM ${rollupLive} r
       WHERE r.project_id IN (SELECT project_id FROM touched) AND r.day >= ${a.from}::date AND r.day < ${a.to}::date
         AND r.tool <> ${M365_COPILOT_TOOL}
       GROUP BY r.project_id
    ), bud AS (
      SELECT al.scope_id AS project_id, SUM(al.budget_usd) AS budget
        FROM allocation al
       WHERE al.scope_type = 'project' AND al.allocation_kind IN ('baseline', 'top-up') AND al.teammate_id IS NULL
         AND al.effective && ${a.range}::tstzrange AND al.scope_id IN (SELECT project_id FROM touched)
       GROUP BY al.scope_id
    ), cls AS MATERIALIZED (
      SELECT per.*, COALESCE(b.budget, 0) AS budget, COALESCE(t.usd, 0) AS ptot
        FROM per LEFT JOIN bud b ON b.project_id = per.project_id LEFT JOIN tot t ON t.project_id = per.project_id
    ), units AS (
      SELECT unit_id,
             SUM(usd) AS total,
             COALESCE(SUM(usd * CASE WHEN ptot > budget THEN budget / ptot ELSE 1 END) FILTER (WHERE project_id IS NOT NULL AND budget > 0), 0) AS covered,
             COALESCE(SUM(usd * CASE WHEN ptot > budget THEN (ptot - budget) / ptot ELSE 0 END) FILTER (WHERE project_id IS NOT NULL AND budget > 0), 0) AS above,
             COALESCE(SUM(usd) FILTER (WHERE project_id IS NOT NULL AND budget = 0), 0) AS nobudget,
             COALESCE(SUM(usd) FILTER (WHERE project_id IS NULL AND NOT prov), 0) AS untagged,
             COALESCE(SUM(usd) FILTER (WHERE project_id IS NULL AND signed_in AND prov), 0) AS unassigned,
             COALESCE(SUM(usd) FILTER (WHERE project_id IS NULL AND NOT signed_in AND prov), 0) AS notbroken,
             COUNT(DISTINCT teammate_id) FILTER (WHERE project_id IS NULL AND signed_in AND NOT prov) AS untagged_people,
             COUNT(DISTINCT teammate_id) FILTER (WHERE project_id IS NULL AND signed_in AND prov) AS unassigned_people,
             COUNT(DISTINCT teammate_id) FILTER (WHERE project_id IS NULL AND NOT signed_in AND prov) AS notbroken_people
        FROM cls GROUP BY unit_id
    ), ranked AS (
      SELECT u.*, (u.above + u.nobudget + u.untagged + u.unassigned + u.notbroken) AS unbacked,
             SUM(u.above + u.nobudget + u.untagged + u.unassigned + u.notbroken) OVER () AS all_unbacked,
             SUM(u.total) OVER () AS all_total, COUNT(*) OVER () AS n_units
        FROM units u
    )
    SELECT x.unit_id::text AS unit_id, ou.display_name AS name, r.code AS region_code,
           x.total::text AS total, x.covered::text AS covered, x.above::text AS above, x.nobudget::text AS nobudget,
           x.untagged::text AS untagged, x.unassigned::text AS unassigned, x.notbroken::text AS notbroken,
           x.untagged_people::int AS untagged_people, x.unassigned_people::int AS unassigned_people, x.notbroken_people::int AS notbroken_people,
           (SELECT COUNT(DISTINCT c.project_id) FROM cls c JOIN project lp ON lp.id = c.project_id AND lp.cost_owning_unit_id = x.unit_id
             WHERE c.unit_id = x.unit_id AND c.budget = 0)::int AS nb_projects,
           COALESCE((SELECT SUM(c.usd) FROM cls c JOIN project lp ON lp.id = c.project_id AND lp.cost_owning_unit_id = x.unit_id
             WHERE c.unit_id = x.unit_id AND c.budget = 0), 0)::text AS nb_led_usd,
           COALESCE((SELECT array_agg(y.project_id::text) FROM (
              SELECT c.project_id FROM cls c JOIN project lp ON lp.id = c.project_id AND lp.cost_owning_unit_id = x.unit_id
               WHERE c.unit_id = x.unit_id AND c.budget = 0
               GROUP BY c.project_id ORDER BY SUM(c.usd) DESC, c.project_id LIMIT ${ASK_PROJECTS_MAX}) y), ARRAY[]::text[]) AS nb_ids,
           x.all_total::text AS all_total, x.all_unbacked::text AS all_unbacked, x.n_units::int AS n_units
      FROM ranked x JOIN org_unit ou ON ou.id = x.unit_id JOIN region r ON r.id = ou.region_id
     ORDER BY x.unbacked DESC, ou.display_name, x.unit_id
     LIMIT ${a.limit} OFFSET ${a.offset}`)
  return [...rows]
}

// why(invariant): the buckets are rounded to cents and the remainder of the rounded total goes to the largest bucket, so the cents add up to the total.
export function allocateCents<K extends string>(raw: Record<K, number>, total: number): Record<K, number> {
  const keys = Object.keys(raw) as K[]
  const cents = Object.fromEntries(keys.map((k) => [k, Math.round(raw[k] * 100)])) as Record<K, number>
  const diff = Math.round(total * 100) - keys.reduce((a, k) => a + cents[k], 0)
  const largest = keys.reduce((best, k) => (raw[k] > raw[best] ? k : best), keys[0]!)
  cents[largest] += diff
  return Object.fromEntries(keys.map((k) => [k, cents[k] / 100])) as Record<K, number>
}

export function fixOf(r: {
  total: number
  unbacked: number
  untagged: number
  unassigned: number
  nobudget: number
  noBudgetAll: number
  above: number
  notBroken: number
  untaggedPeople: number
  unassignedPeople: number
  notBrokenPeople: number
  noBudgetProjects: number
  noBudgetIds: string[]
}): BackingFix {
  const options: BackingFix[] = [
    {
      kind: 'reminder',
      usd: r.untagged,
      // why(invariant): the amount counts everyone with untagged work, a reminder reaches only people who have signed in; so the line never attributes the amount to the people count, and the button is offered only when someone can be reached.
      line: `${usd0(r.untagged)} of usage is on no project.${r.untaggedPeople > 0 ? ` ${plural(r.untaggedPeople, 'person can', 'people can')} be reminded.` : ''}`,
      buttonLabel: r.untaggedPeople > 0 ? 'Send the reminder' : null,
      projectIds: [],
      projects: [],
    },
    {
      kind: 'assign',
      usd: r.unassigned,
      line: `${plural(r.unassignedPeople, 'person uses', 'people use')} a tool that is tagged by assignment, and ${usd0(r.unassigned)} has no project.`,
      buttonLabel: 'Assign their work',
      projectIds: [],
      projects: [],
    },
    {
      kind: 'ask',
      usd: r.noBudgetAll,
      line:
        r.noBudgetProjects === 0
          ? `${usd0(r.noBudgetAll)} is on projects of other units that run with no budget.`
          : `${plural(r.noBudgetProjects, 'project of this unit runs', 'projects of this unit run')} with no budget: ${usd0(r.nobudget)}.${r.noBudgetAll - r.nobudget >= 0.5 ? ` ${usd0(r.noBudgetAll)} is on projects with no budget in all.` : ''}${r.noBudgetProjects > ASK_PROJECTS_MAX ? ` The button asks about the largest ${ASK_PROJECTS_MAX}.` : ''}`,
      buttonLabel: r.noBudgetProjects > 0 ? 'Ask their managers' : null,
      projectIds: r.noBudgetProjects > 0 ? r.noBudgetIds : [],
      projects: [],
    },
    {
      kind: 'above',
      usd: r.above,
      line: `${usd0(r.above)} is above what the budgets of its projects allow.`,
      buttonLabel: null,
      projectIds: [],
      projects: [],
    },
    {
      kind: 'not-broken-down',
      usd: r.notBroken,
      line: `${usd0(r.notBroken)} reported by the provider for ${plural(r.notBrokenPeople, 'person who has', 'people who have')} not signed in, with no project yet.`,
      buttonLabel: null,
      projectIds: [],
      projects: [],
    },
  ]
  const best = options.sort((x, y) => y.usd - x.usd)[0]!
  const small = r.unbacked < r.total * NOTHING_LARGE_SHARE && r.unbacked < NOTHING_LARGE_USD
  if (best.usd <= 0 || small) {
    return { kind: 'none', usd: 0, line: 'Nothing large', buttonLabel: null, projectIds: [], projects: [] }
  }
  return best
}

// why(rbac): a project is named, with its managers, only to a viewer who may already open it.
async function nameableProjects(tx: Tx, viewer: Pick<Session, 'teammateId' | 'role' | 'regionId'>, ids: string[], at: string): Promise<Map<string, BackingProject>> {
  const seen = await visibleProjectIds(tx, viewer, ids, at)
  if (seen.size === 0) return new Map()
  const rows = await tx.execute<{ id: string; code: string; name: string; managers: string[] | null }>(sql`
    SELECT p.id::text AS id, p.code, p.display_name AS name,
           (SELECT array_agg(COALESCE(NULLIF(mt.display_name, ''), mt.email) ORDER BY lower(pa.effective), mt.id)
              FROM project_assignment pa JOIN teammate mt ON mt.id = pa.teammate_id
             WHERE pa.project_id = p.id AND pa.role = 'manager' AND pa.effective @> ${at}::timestamptz
               AND mt.is_active AND mt.signed_in_at IS NOT NULL) AS managers
      FROM project p WHERE p.id = ANY(${sql.param([...seen])}::uuid[])`)
  return new Map([...rows].map((r) => [r.id, { id: r.id, code: r.code, name: r.name, managers: r.managers ?? [] }]))
}

export function backingSentence(a: { scopeName: string; totalUsd: number; unbackedUsd: number; top: { name: string; unbackedUsd: number }[]; throughDay: string | null }): string {
  if (a.throughDay === null || a.totalUsd <= 0) return 'No spend has settled yet this month.'
  if (a.unbackedUsd < 0.5) return `All of ${a.scopeName}'s ${usd0(a.totalUsd)} has a project budget behind it this month.`
  const head = `${usd0(a.unbackedUsd)} of ${a.scopeName}'s ${usd0(a.totalUsd)} has no budget behind it this month.`
  const first = a.top.slice(0, 2).filter((u) => u.unbackedUsd > 0)
  if (first.length === 0) return head
  const share = first.reduce((s, u) => s + u.unbackedUsd, 0) / a.unbackedUsd
  const pct = Math.round(share * 100)
  if (first.length === 1) return `${head} ${first[0]!.name} holds ${pct >= 100 ? 'all of it' : `${pct}% of that`}.`
  return `${head} ${first[0]!.name} and ${first[1]!.name} hold ${pct}% of that.`
}

export async function loadUnitBacking(
  tx: Tx,
  args: {
    units: readonly (BackingScopeUnit & { canAct: boolean })[]
    viewer: Pick<Session, 'teammateId' | 'role' | 'regionId'>
    scopeName: string
    clock: ServerClock
    limit?: number
    offset?: number
  },
): Promise<UnitBacking> {
  const { units, clock } = args
  const limit = args.limit ?? BACKING_PAGE
  const offset = args.offset ?? 0
  const cur = clock.today.slice(0, 7)
  const from = `${cur}-01`
  const throughDay = clock.settledThrough >= from ? clock.settledThrough : null
  const empty: UnitBacking = {
    month: cur,
    throughDay,
    sentence: backingSentence({ scopeName: args.scopeName, totalUsd: 0, unbackedUsd: 0, top: [], throughDay }),
    scopeName: args.scopeName,
    totalUsd: 0,
    unbackedUsd: 0,
    units: [],
    total: 0,
    offset,
    limit,
    nextOffset: null,
  }
  if (throughDay === null || units.length === 0) return empty
  const rows = await readBacking(tx, {
    unitIds: units.map((u) => u.id),
    from,
    to: shiftUtcDay(throughDay, 1),
    range: periodRange(Number(cur.slice(0, 4)), cur).range,
    limit,
    offset,
  })
  const canAct = new Map(units.map((u) => [u.id, u.canAct]))
  const nameable = await nameableProjects(
    tx,
    args.viewer,
    rows.filter((r) => r.nb_projects > 0 && canAct.get(r.unit_id) === true).flatMap((r) => r.nb_ids ?? []),
    clock.now,
  )
  const out: BackingUnit[] = rows.map((r) => {
    const total = round2(Number(r.total))
    const buckets = allocateCents(
      {
        covered: Number(r.covered),
        above: Number(r.above),
        'no-budget': Number(r.nobudget),
        'no-project': Number(r.untagged) + Number(r.unassigned),
        'not-broken-down': Number(r.notbroken),
      },
      total,
    )
    const unbackedUsd = round2(total - buckets.covered)
    const fix = fixOf({
      total,
      unbacked: unbackedUsd,
      untagged: Number(r.untagged),
      unassigned: Number(r.unassigned),
      nobudget: Number(r.nb_led_usd),
      noBudgetAll: buckets['no-budget'],
      above: buckets.above,
      notBroken: buckets['not-broken-down'],
      untaggedPeople: r.untagged_people,
      unassignedPeople: r.unassigned_people,
      notBrokenPeople: r.notbroken_people,
      noBudgetProjects: r.nb_projects,
      noBudgetIds: r.nb_ids ?? [],
    })
    if (fix.kind === 'ask') {
      fix.projects = fix.projectIds.flatMap((id) => nameable.get(id) ?? [])
      fix.projectIds = fix.projects.map((p) => p.id)
    }
    return {
      unitId: r.unit_id,
      name: r.name,
      regionCode: r.region_code,
      totalUsd: total,
      unbackedUsd,
      buckets,
      fix,
      canAct: canAct.get(r.unit_id) === true,
      assignHref: assignUnitPeopleHref(r.unit_id),
    }
  })
  const first = rows[0]
  const totalUsd = round2(Number(first?.all_total ?? 0))
  const unbackedUsd = round2(Number(first?.all_unbacked ?? 0))
  const nUnits = first?.n_units ?? 0
  return {
    month: cur,
    throughDay,
    sentence: backingSentence({
      scopeName: args.scopeName,
      totalUsd,
      unbackedUsd,
      top: offset === 0 ? out.map((u) => ({ name: u.name, unbackedUsd: u.unbackedUsd })) : [],
      throughDay,
    }),
    scopeName: args.scopeName,
    totalUsd,
    unbackedUsd,
    units: out,
    total: nUnits,
    offset,
    limit,
    nextOffset: offset + limit < nUnits ? offset + limit : null,
  }
}
