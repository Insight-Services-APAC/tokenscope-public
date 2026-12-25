import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { isPlatformAdmin } from '../../shared/auth/roles'
import {
  SMALL_GROUP_MIN,
  type AssignmentPreview,
  type AssignmentStatus,
  type AssignmentView,
} from '../../shared/schemas/usage-assignment'
import {
  couldAssignTodayEach,
  coversAllPredicate,
  isAssignAdmin,
  managesProjectPredicate,
  peopleAuthorityPredicate,
  runsProjectPredicate,
  type Caller,
  type MakerCheck,
} from './authority'
import { problem } from './service'
import type { ProjectAssignedSpend } from '../usage/complete-spend'
import { rollupLive } from '../usage/m365-lane'

type Tx = PostgresJsDatabase<typeof schema>

const LIST_PEOPLE = 20
const LIST_MAX = 200

const ISO = sql.raw(`'YYYY-MM-DD"T"HH24:MI:SS"Z"'`)
const iso = (col: SQL): SQL => sql`to_char(${col} AT TIME ZONE 'UTC', ${ISO})`

function coversAnyPredicate(caller: Caller): SQL {
  if (isPlatformAdmin(caller.role)) return sql`TRUE`
  return sql`EXISTS (
      SELECT 1 FROM usage_assignment_target t
        LEFT JOIN teammate tm ON tm.id = t.teammate_id
        JOIN org_unit u ON u.id = COALESCE(t.org_unit_id, tm.org_unit_id)
       WHERE t.assignment_id = a.id AND ${peopleAuthorityPredicate(caller, 'u')})`
}

function anyProjectPredicate(caller: Caller, at: string, which: 'runs' | 'manages'): SQL {
  const test = which === 'runs' ? runsProjectPredicate(caller, at, 'p', 'cou') : managesProjectPredicate(caller, at, 'p')
  return sql`EXISTS (
      SELECT 1 FROM usage_assignment_share s
        JOIN project p ON p.id = s.project_id
        JOIN org_unit cou ON cou.id = p.cost_owning_unit_id
       WHERE s.assignment_id = a.id AND ${test})`
}

function visiblePredicate(caller: Caller, at: string): SQL {
  if (isPlatformAdmin(caller.role)) return sql`TRUE`
  return sql`(a.created_by = ${caller.teammateId}::uuid
              OR ${coversAnyPredicate(caller)}
              OR ${anyProjectPredicate(caller, at, 'runs')}
              OR EXISTS (SELECT 1 FROM usage_assignment o
                          WHERE o.id = a.replaces_id AND o.created_by = ${caller.teammateId}::uuid))`
}

function coveredDaySql(today: string): SQL {
  return sql`LEAST(GREATEST(${today}::date, a.from_day), COALESCE(a.to_day, 'infinity'::date))`
}

function coveredTodaySql(today: string): SQL {
  const day = coveredDaySql(today)
  return sql`CASE WHEN a.replaces_id IS NULL THEN
             (SELECT COUNT(DISTINCT m.teammate_id)::int FROM usage_assignment_member m
               WHERE m.assignment_id = a.id AND m.from_day <= ${day}
                 AND (m.to_day IS NULL OR m.to_day >= ${day})
                 AND NOT EXISTS (SELECT 1 FROM usage_assignment_leave l
                                  WHERE l.assignment_id = a.id AND l.teammate_id = m.teammate_id))
           ELSE
             (SELECT COUNT(*)::int FROM (
                SELECT tm.id FROM usage_assignment_target t
                  JOIN teammate tm ON tm.id = t.teammate_id AND NOT tm.provisional
                 WHERE t.assignment_id = a.id
                UNION
                SELECT tm.id FROM usage_assignment_target t
                  JOIN org_unit u ON u.id = t.org_unit_id
                  JOIN org_unit pu ON pu.path <@ u.path AND pu.region_id = u.region_id
                  JOIN teammate tm ON tm.org_unit_id = pu.id AND NOT tm.provisional
                 WHERE t.assignment_id = a.id) x)
           END`
}

function decidesPredicate(caller: Caller, at: string): SQL {
  if (isPlatformAdmin(caller.role)) return sql`TRUE`
  const manager = managesProjectPredicate(caller, at, 'p')
  if (caller.role === 'admin') return sql`(p.region_id = ${caller.regionId}::uuid OR ${manager})`
  return manager
}

interface Row extends Record<string, unknown> {
  id: string
  status: AssignmentStatus
  replaces_id: string | null
  change_id: string | null
  from_day: string
  to_day: string | null
  tools: string[] | null
  activity: string | null
  note: string | null
  version: number
  created_at: string
  lapse_at: string | null
  confirm_due: string | null
  creator_id: string
  creator_name: string
  creator_active: boolean
  shares: Array<{ projectId: string; projectName: string; pct: number; accepted: boolean; projectEnded: boolean; canDecide: boolean }> | null
  people: Array<{ id: string; name: string }> | null
  people_count: number
  units: Array<{ id: string; name: string }> | null
  covered: number
  covers_all: boolean
  manages_any: boolean
  rebuild_days: number | null
  of_by_me: boolean
  of_admin: boolean
}

interface Rights {
  mineActs: boolean
  mineCouldEdit: boolean
  assignerActs: boolean
  ofMineActs: boolean
}

// why(perf): an admin over all its people may do everything either way, and a stand-in may only answer a due question, so only the other rows are checked.
function makerChecks(caller: Caller, r: Row, today: string): MakerCheck[] {
  const admin = isAssignAdmin(caller) && r.covers_all
  const mine = r.creator_id === caller.teammateId
  const open = r.status === 'waiting' || r.status === 'active'
  const standIn = r.status === 'active' && r.to_day === null && r.covers_all && r.creator_active && confirmAsked(r, today)
  const checks: MakerCheck[] = []
  if (!admin && ((mine && open) || standIn)) checks.push({ assignmentId: r.id, creatorId: r.creator_id, over: r.status === 'active' ? 'any' : 'all' })
  if (!r.of_admin && r.of_by_me && r.replaces_id !== null) checks.push({ assignmentId: r.replaces_id, creatorId: caller.teammateId, over: 'any' })
  return checks
}

function rightsOf(caller: Caller, r: Row, today: string, able: ReadonlySet<string>): Rights {
  const mine = r.creator_id === caller.teammateId
  const could = makerChecks(caller, r, today).every((c) => c.assignmentId !== r.id || able.has(r.id))
  return {
    mineActs: mine && (r.status !== 'active' || could),
    mineCouldEdit: mine && could,
    assignerActs: r.creator_active && could,
    ofMineActs: !r.of_admin && r.of_by_me && r.replaces_id !== null && able.has(r.replaces_id),
  }
}

export function confirmAsked(r: { confirm_due: string | null; creator_active: boolean }, today: string): boolean {
  return !r.creator_active || (r.confirm_due !== null && r.confirm_due <= today)
}

function toView(r: Row, caller: Caller, today: string, able: ReadonlySet<string>): AssignmentView {
  const open = r.status === 'waiting' || r.status === 'active'
  const admin = isAssignAdmin(caller) && r.covers_all
  const rights = rightsOf(caller, r, today, able)
  const assignerOrAdmin = rights.mineActs || admin
  const shares = r.shares ?? []
  const isChange = r.replaces_id !== null
  return {
    id: r.id,
    status: r.status,
    replacesId: r.replaces_id,
    changeId: r.change_id,
    version: r.version,
    shares: shares.map(({ canDecide: _c, ...s }) => s),
    people: r.people ?? [],
    peopleCount: r.people_count,
    units: r.units ?? [],
    coveredCount: r.covered,
    fromDay: r.from_day,
    toDay: r.to_day,
    tools: r.tools,
    activity: r.activity,
    note: r.note,
    createdBy: { id: r.creator_id, name: r.creator_name, active: r.creator_active },
    createdAt: r.created_at,
    lapseAt: r.lapse_at,
    confirmDue: r.confirm_due,
    updating: r.rebuild_days === null ? null : { daysLeft: Math.max(1, Number(r.rebuild_days)) },
    can: isChange
      ? {
          edit: false,
          end: false,
          delete: r.status === 'waiting' && (assignerOrAdmin || rights.ofMineActs || r.of_admin),
          decide: r.status === 'waiting' && shares.some((s) => s.canDecide),
          confirm: false,
        }
      : {
          edit: open && (rights.mineCouldEdit || admin),
          end: open && (rights.mineActs || isPlatformAdmin(caller.role) || r.covers_all || r.manages_any),
          delete: r.status !== 'deleted' && assignerOrAdmin,
          decide: r.status === 'waiting' && shares.some((s) => s.canDecide),
          confirm:
            r.status === 'active' &&
            r.to_day === null &&
            (assignerOrAdmin || (!rights.assignerActs && r.covers_all)) &&
            confirmAsked({ confirm_due: r.confirm_due, creator_active: rights.assignerActs }, today),
        },
  }
}

function selectAssignments(caller: Caller, at: string, today: string, where: SQL, tail: SQL, peopleLimit: number | null): SQL {
  const limit = peopleLimit === null ? sql`` : sql`LIMIT ${peopleLimit}`
  return sql`
    SELECT a.id::text AS id, a.status, a.replaces_id::text AS replaces_id,
           (SELECT ch.id::text FROM usage_assignment ch
             WHERE ch.replaces_id = a.id AND ch.status = 'waiting') AS change_id,
           COALESCE((SELECT o.created_by = ${caller.teammateId}::uuid
                       FROM usage_assignment o WHERE o.id = a.replaces_id), FALSE) AS of_by_me,
           COALESCE((SELECT ${isAssignAdmin(caller) ? sql`TRUE` : sql`FALSE`} AND ${coversAllPredicate(caller, sql`o.id`)}
                       FROM usage_assignment o WHERE o.id = a.replaces_id), FALSE) AS of_admin,
           a.from_day::text AS from_day, a.to_day::text AS to_day,
           a.tools, a.activity, a.note, a.version,
           ${iso(sql`a.created_at`)} AS created_at, ${iso(sql`a.lapse_at`)} AS lapse_at,
           a.confirm_due::text AS confirm_due,
           c.id::text AS creator_id, COALESCE(c.display_name, c.email) AS creator_name,
           (c.is_active AND c.signed_in_at IS NOT NULL) AS creator_active,
           (SELECT jsonb_agg(jsonb_build_object(
                     'projectId', s.project_id, 'projectName', p.display_name, 'pct', s.pct,
                     'accepted', s.accepted_at IS NOT NULL,
                     'projectEnded', (p.end_date IS NOT NULL AND p.end_date <= ${at}::timestamptz),
                     'canDecide', (s.accepted_at IS NULL
                                   AND (a.lapse_at IS NULL OR a.lapse_at > ${at}::timestamptz)
                                   AND ${decidesPredicate(caller, at)}))
                   ORDER BY s.pct DESC, s.project_id)
              FROM usage_assignment_share s JOIN project p ON p.id = s.project_id
             WHERE s.assignment_id = a.id) AS shares,
           (SELECT jsonb_agg(jsonb_build_object('id', x.id, 'name', x.name) ORDER BY x.name, x.id)
              FROM (SELECT tm.id, COALESCE(tm.display_name, tm.email) AS name
                      FROM usage_assignment_target t JOIN teammate tm ON tm.id = t.teammate_id
                     WHERE t.assignment_id = a.id
                     ORDER BY 2, 1 ${limit}) x) AS people,
           (SELECT COUNT(*)::int FROM usage_assignment_target t
             WHERE t.assignment_id = a.id AND t.teammate_id IS NOT NULL) AS people_count,
           (SELECT jsonb_agg(jsonb_build_object('id', u.id, 'name', u.display_name) ORDER BY u.display_name, u.id)
              FROM usage_assignment_target t JOIN org_unit u ON u.id = t.org_unit_id
             WHERE t.assignment_id = a.id) AS units,
           ${coveredTodaySql(today)} AS covered,
           ${coversAllPredicate(caller, sql`a.id`)} AS covers_all,
           ${anyProjectPredicate(caller, at, 'manages')} AS manages_any,
           (SELECT (b.last_day - LEAST(b.first_day, COALESCE(b.rewind_day, b.first_day)) + 1)::int
              FROM usage_rollup_rebuild b WHERE b.dedupe_key = 'assignment:' || a.id::text) AS rebuild_days
      FROM usage_assignment a
      JOIN teammate c ON c.id = a.created_by
     WHERE ${visiblePredicate(caller, at)} AND ${where}
     ${tail}`
}

export interface ListOptions {
  view: 'all' | 'mine' | 'waiting'
  statuses?: AssignmentStatus[]
  projectId?: string
  limit?: number
  offset?: number
}

export async function listAssignments(tx: Tx, caller: Caller, clock: { at: string; today: string }, opts: ListOptions) {
  const statuses = opts.statuses ?? (opts.view === 'waiting' ? ['waiting'] : ['waiting', 'active'])
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), LIST_MAX)
  const offset = Math.max(opts.offset ?? 0, 0)
  const filters: SQL[] = [sql`a.status = ANY(${sql.param(statuses)}::text[])`]
  if (opts.view !== 'waiting') filters.push(sql`a.replaces_id IS NULL`)
  if (opts.view === 'mine') filters.push(sql`a.created_by = ${caller.teammateId}::uuid`)
  if (opts.view === 'waiting') {
    filters.push(sql`(a.lapse_at IS NULL OR a.lapse_at > ${clock.at}::timestamptz)`)
    filters.push(sql`EXISTS (
      SELECT 1 FROM usage_assignment_share s JOIN project p ON p.id = s.project_id
       WHERE s.assignment_id = a.id AND s.accepted_at IS NULL AND ${decidesPredicate(caller, clock.at)})`)
  }
  if (opts.projectId) {
    filters.push(sql`EXISTS (SELECT 1 FROM usage_assignment_share s
                              WHERE s.assignment_id = a.id AND s.project_id = ${opts.projectId}::uuid)`)
  }
  const where = sql.join(filters, sql` AND `)
  const rows = await tx.execute<Row>(
    selectAssignments(
      caller,
      clock.at,
      clock.today,
      where,
      sql`ORDER BY (a.status = 'waiting') DESC, a.created_at DESC, a.id LIMIT ${limit + 1} OFFSET ${offset}`,
      LIST_PEOPLE,
    ),
  )
  const able = await couldAssignTodayEach(tx, [...rows].flatMap((r) => makerChecks(caller, r, clock.today)))
  const all = [...rows].map((r) => toView(r, caller, clock.today, able))
  return { assignments: all.slice(0, limit), more: all.length > limit }
}

export async function getAssignment(tx: Tx, caller: Caller, clock: { at: string; today: string }, id: string) {
  const rows = await tx.execute<Row>(
    selectAssignments(caller, clock.at, clock.today, sql`a.id = ${id}::uuid AND a.status <> 'deleted'`, sql``, null),
  )
  const r = [...rows][0]
  if (!r) throw problem(404, 'Assignment not found', 'No assignment matches the supplied id.')
  return toView(r, caller, clock.today, await couldAssignTodayEach(tx, makerChecks(caller, r, clock.today)))
}

export interface ProjectAssignmentLine {
  id: string
  status: AssignmentStatus
  changeOf: string | null
  pct: number
  units: string[]
  namedCount: number
  coveredCount: number
  fromDay: string
  toDay: string | null
  tools: string[] | null
}

export async function projectAssignmentLines(
  tx: Tx,
  projectId: string,
  today: string,
): Promise<{ lines: ProjectAssignmentLine[]; more: boolean }> {
  const rows = await tx.execute<{
    id: string
    status: AssignmentStatus
    replaces_id: string | null
    pct: number
    units: string[] | null
    named: number
    covered: number
    from_day: string
    to_day: string | null
    tools: string[] | null
  }>(sql`
    SELECT a.id::text AS id, a.status, a.replaces_id::text AS replaces_id, s.pct,
           a.from_day::text AS from_day, a.to_day::text AS to_day, a.tools,
           (SELECT array_agg(u.display_name ORDER BY u.display_name)
              FROM usage_assignment_target t JOIN org_unit u ON u.id = t.org_unit_id
             WHERE t.assignment_id = a.id) AS units,
           (SELECT COUNT(*)::int FROM usage_assignment_target t
             WHERE t.assignment_id = a.id AND t.teammate_id IS NOT NULL) AS named,
           ${coveredTodaySql(today)} AS covered
      FROM usage_assignment_share s
      JOIN usage_assignment a ON a.id = s.assignment_id
     WHERE s.project_id = ${projectId}::uuid AND a.status IN ('waiting', 'active')
       AND (a.to_day IS NULL OR a.to_day >= ${today}::date)
     ORDER BY (a.status = 'active') DESC, a.from_day, a.id
     LIMIT ${LIST_MAX + 1}`)
  const lines = [...rows].slice(0, LIST_MAX).map((r) => ({
    id: r.id,
    status: r.status,
    changeOf: r.replaces_id,
    pct: r.pct,
    units: r.units ?? [],
    namedCount: r.named,
    coveredCount: r.covered,
    fromDay: r.from_day,
    toDay: r.to_day,
    tools: r.tools,
  }))
  return { lines, more: [...rows].length > LIST_MAX }
}

export type PeopleGrant = SQL | null | false

export interface AssignmentLabel {
  id: string
  units: string[]
  namedCount: number
  coveredCount: number
  fromDay: string
  toDay: string | null
  amountShown: boolean
}

export async function assignmentLabels(
  tx: Tx,
  ids: readonly string[],
  today: string,
  grant: PeopleGrant,
): Promise<Map<string, AssignmentLabel>> {
  if (ids.length === 0) return new Map()
  const granted =
    grant === false
      ? sql`FALSE`
      : grant === null
        ? sql`TRUE`
        : sql`(EXISTS (SELECT 1 FROM usage_assignment_member m WHERE m.assignment_id = a.id)
           AND NOT EXISTS (
            SELECT 1 FROM usage_assignment_member m
              JOIN teammate t ON t.id = m.teammate_id
              LEFT JOIN org_unit ou ON ou.id = t.org_unit_id
             WHERE m.assignment_id = a.id
               AND NOT COALESCE(ou.id IS NOT NULL AND ${grant}, FALSE)))`
  const rows = await tx.execute<{
    id: string
    units: string[] | null
    named: number
    covered: number
    from_day: string
    to_day: string | null
    granted: boolean
  }>(sql`
    SELECT a.id::text AS id, a.from_day::text AS from_day, a.to_day::text AS to_day,
           (SELECT array_agg(u.display_name ORDER BY u.display_name)
              FROM usage_assignment_target t JOIN org_unit u ON u.id = t.org_unit_id
             WHERE t.assignment_id = a.id) AS units,
           (SELECT COUNT(*)::int FROM usage_assignment_target t
             WHERE t.assignment_id = a.id AND t.teammate_id IS NOT NULL) AS named,
           ${coveredTodaySql(today)} AS covered,
           ${granted} AS granted
      FROM usage_assignment a
     WHERE a.id = ANY(${sql.param([...ids])}::uuid[])`)
  return new Map(
    [...rows].map((r) => [
      r.id,
      {
        id: r.id,
        units: r.units ?? [],
        namedCount: r.named,
        coveredCount: r.covered,
        fromDay: r.from_day,
        toDay: r.to_day,
        amountShown: r.granted === true || r.covered >= SMALL_GROUP_MIN,
      },
    ]),
  )
}

export interface ProjectAssignedLine extends AssignmentLabel {
  people: number
  costUsd: number
  tokens: number
  lastEvent: string | null
  unpriced: boolean
}

export interface ProjectAssignedOther {
  assignments: number
  costUsd: number
  tokens: number
  lastEvent: string | null
  unpriced: boolean
}

export interface ProjectAssignedView {
  lines: ProjectAssignedLine[]
  other: ProjectAssignedOther | null
}

export async function projectAssignedLines(
  tx: Tx,
  spend: readonly ProjectAssignedSpend[],
  today: string,
  grant: () => Promise<PeopleGrant>,
): Promise<ProjectAssignedView> {
  if (spend.length === 0) return { lines: [], other: null }
  const labels = await assignmentLabels(tx, spend.map((a) => a.assignmentId), today, await grant())
  const lines = spend.map((a) => {
    const label = labels.get(a.assignmentId)
    return {
      id: a.assignmentId,
      units: label?.units ?? [],
      namedCount: label?.namedCount ?? 0,
      coveredCount: label?.coveredCount ?? 0,
      fromDay: label?.fromDay ?? '',
      toDay: label?.toDay ?? null,
      amountShown: label?.amountShown === true,
      people: a.people,
      costUsd: a.costUsd,
      tokens: a.tokens,
      lastEvent: a.lastEvent,
      unpriced: a.unpriced === true,
    }
  })
  // why(security): hidden lines are ordered by start day and id, never by dollars, so the order cannot reveal a hidden amount.
  const byStart = (a: ProjectAssignedLine, b: ProjectAssignedLine) => a.fromDay.localeCompare(b.fromDay) || a.id.localeCompare(b.id)
  const shown = lines.filter((l) => l.amountShown)
  const hidden = lines.filter((l) => !l.amountShown).sort(byStart)
  if (hidden.length === 0) return { lines: shown, other: null }
  if (shown.length === 0) return { lines: hidden, other: null }
  const day = coveredDaySql(today)
  const together = await tx.execute<{ n: number }>(sql`
    SELECT COUNT(DISTINCT m.teammate_id)::int AS n
      FROM usage_assignment a
      JOIN usage_assignment_member m ON m.assignment_id = a.id
     WHERE a.id = ANY(${sql.param(hidden.map((l) => l.id))}::uuid[])
       AND m.from_day <= ${day}
       AND (m.to_day IS NULL OR m.to_day >= ${day})
       AND NOT EXISTS (SELECT 1 FROM usage_assignment_leave l
                        WHERE l.assignment_id = a.id AND l.teammate_id = m.teammate_id)`)
  if (([...together][0]?.n ?? 0) < SMALL_GROUP_MIN) {
    return { lines: lines.map((l) => ({ ...l, amountShown: false })).sort(byStart), other: null }
  }
  return {
    lines: [...shown, ...hidden],
    other: {
      assignments: hidden.length,
      costUsd: hidden.reduce((a, l) => a + l.costUsd, 0),
      tokens: hidden.reduce((a, l) => a + l.tokens, 0),
      lastEvent: hidden.reduce<string | null>((a, l) => (l.lastEvent && (!a || l.lastEvent > a) ? l.lastEvent : a), null),
      unpriced: hidden.some((l) => l.unpriced),
    },
  }
}

export interface MyCoverageItem {
  id: string
  shares: Array<{ projectId: string; projectName: string; pct: number; projectEnded: boolean }>
  by: string
  byActive: boolean
  fromDay: string
  toDay: string | null
  viaUnit: string | null
  tools: string[] | null
}

export async function myCoverage(tx: Tx, teammateId: string, clock: { at: string }, floor: string): Promise<MyCoverageItem[]> {
  const rows = await tx.execute<{
    id: string
    by: string
    by_active: boolean
    from_day: string
    to_day: string | null
    via_unit: string | null
    tools: string[] | null
    shares: MyCoverageItem['shares'] | null
  }>(sql`
    SELECT a.id::text AS id, COALESCE(c.display_name, c.email) AS by, a.tools,
           (c.is_active AND c.signed_in_at IS NOT NULL) AS by_active,
           lower(x.days)::text AS from_day,
           CASE WHEN upper_inf(x.days) THEN NULL ELSE (upper(x.days) - 1)::text END AS to_day,
           (SELECT u.display_name FROM org_unit u WHERE u.id = x.via_unit_id) AS via_unit,
           (SELECT jsonb_agg(jsonb_build_object(
                     'projectId', s.project_id, 'projectName', p.display_name, 'pct', s.pct,
                     'projectEnded', (p.end_date IS NOT NULL AND p.end_date <= ${clock.at}::timestamptz))
                   ORDER BY s.pct DESC, s.project_id)
              FROM usage_assignment_share s JOIN project p ON p.id = s.project_id
             WHERE s.assignment_id = a.id) AS shares
      FROM usage_assignment a
      JOIN teammate c ON c.id = a.created_by
      JOIN LATERAL (
        SELECT range_merge(range_agg(d.days)) AS days,
               (array_agg(d.via_unit_id ORDER BY d.open DESC, d.rank DESC, d.from_day DESC))[1] AS via_unit_id
          FROM (
            SELECT daterange(a.from_day, a.to_day, '[]') * daterange(m.from_day, m.to_day, '[]') AS days,
                   m.via_unit_id, m.rank, m.from_day,
                   (m.to_day IS NULL OR m.to_day >= (${clock.at}::timestamptz AT TIME ZONE 'UTC')::date) AS open
              FROM usage_assignment_member m
             WHERE m.assignment_id = a.id AND m.teammate_id = ${teammateId}::uuid
               AND NOT isempty(daterange(a.from_day, a.to_day, '[]') * daterange(m.from_day, m.to_day, '[]'))
          ) d
        HAVING COUNT(*) > 0
      ) x ON TRUE
     WHERE a.status = 'active'
       AND (upper_inf(x.days) OR upper(x.days) > ${floor}::date)
       AND NOT EXISTS (SELECT 1 FROM usage_assignment_leave l
                        WHERE l.assignment_id = a.id AND l.teammate_id = ${teammateId}::uuid)
     ORDER BY lower(x.days) DESC, a.id
     LIMIT ${LIST_MAX}`)
  return [...rows].map((r) => ({
    id: r.id,
    shares: r.shares ?? [],
    by: r.by,
    byActive: r.by_active,
    fromDay: r.from_day,
    toDay: r.to_day,
    viaUnit: r.via_unit,
    tools: r.tools,
  }))
}

export interface MyDefault {
  tool: string
  fromDay: string
  shares: Array<{ projectId: string; projectName: string; pct: number; projectEnded: boolean }>
}

export async function myDefaults(tx: Tx, teammateId: string, clock: { at: string; today: string }) {
  const defaults = await tx.execute<{ tool: string; from_day: string; shares: MyDefault['shares'] | null }>(sql`
    SELECT d.tool, d.from_day::text AS from_day,
           (SELECT jsonb_agg(jsonb_build_object(
                     'projectId', s.project_id, 'projectName', p.display_name, 'pct', s.pct,
                     'projectEnded', (p.end_date IS NOT NULL AND p.end_date <= ${clock.at}::timestamptz))
                   ORDER BY s.pct DESC, s.project_id)
              FROM person_default_share s JOIN project p ON p.id = s.project_id
             WHERE s.default_id = d.id) AS shares
      FROM person_default_project d
     WHERE d.teammate_id = ${teammateId}::uuid AND d.from_day <= ${clock.today}::date
       AND (d.to_day IS NULL OR d.to_day >= ${clock.today}::date)
     ORDER BY (d.tool = '*') DESC, d.tool`)
  const choices = await tx.execute<{ id: string; name: string; tools: string[] | null }>(sql`
    WITH mine AS (
      SELECT pa.project_id, NULL::text[] AS tools
        FROM project_assignment pa
       WHERE pa.teammate_id = ${teammateId}::uuid AND pa.effective @> ${clock.at}::timestamptz
      UNION ALL
      SELECT s.project_id, a.tools
        FROM usage_assignment a
        JOIN usage_assignment_share s ON s.assignment_id = a.id
        JOIN usage_assignment_member m ON m.assignment_id = a.id AND m.teammate_id = ${teammateId}::uuid
       WHERE a.status = 'active'
         AND (daterange(a.from_day, a.to_day, '[]') * daterange(m.from_day, m.to_day, '[]')) @> ${clock.today}::date
         AND NOT EXISTS (SELECT 1 FROM usage_assignment_leave l
                          WHERE l.assignment_id = a.id AND l.teammate_id = ${teammateId}::uuid)
    )
    SELECT p.id::text AS id, p.display_name AS name,
           CASE WHEN bool_or(mine.tools IS NULL) THEN NULL
                ELSE (SELECT array_agg(DISTINCT t ORDER BY t) FROM mine m2, unnest(m2.tools) t
                       WHERE m2.project_id = p.id) END AS tools
      FROM mine JOIN project p ON p.id = mine.project_id
     WHERE p.end_date IS NULL OR p.end_date > ${clock.at}::timestamptz
     GROUP BY p.id, p.display_name
     ORDER BY p.display_name, p.id`)
  return {
    defaults: [...defaults].map((d): MyDefault => ({ tool: d.tool, fromDay: d.from_day, shares: d.shares ?? [] })),
    choices: [...choices].map((c) => ({ projectId: c.id, projectName: c.name, tools: c.tools })),
  }
}

export function coveredPeopleSql(people: string[], units: string[]): SQL {
  return sql`
    SELECT x.id, MAX(x.rank) AS rank FROM (
      SELECT t.id, 1000 AS rank FROM teammate t WHERE t.id = ANY(${sql.param(people)}::uuid[]) AND NOT t.provisional
      UNION ALL
      SELECT tm.id, nlevel(u.path) FROM org_unit u
        JOIN org_unit pu ON pu.path <@ u.path AND pu.region_id = u.region_id
        JOIN teammate tm ON tm.org_unit_id = pu.id AND NOT tm.provisional
       WHERE u.id = ANY(${sql.param(units)}::uuid[])
    ) x GROUP BY x.id`
}

export interface EstimateInput {
  shares: Array<{ projectId: string; pct: number }>
  people: string[]
  units: string[]
  fromDay: string
  toDay: string | null
  tools: string[] | null
  assignmentId?: string
}

export type AmountStanding = 'grant' | 'none' | 'outside'

export type Estimate = Pick<
  AssignmentPreview,
  'asOf' | 'coveredCount' | 'amountsShown' | 'wouldCount' | 'staysTagged' | 'staysDefault' | 'staysAssigned' | 'frozen' | 'noPriceTools' | 'closedMonths' | 'earliestDay'
> & {
  month: {
    moves: number
    alreadyOn: Map<string, number>
  } | null
}

const cents = (x: number) => Math.round(x * 100) / 100

export function splitByShares(
  amount: number,
  shares: ReadonlyArray<{ projectId: string; pct: number }>,
): Array<{ projectId: string; usd: number }> {
  const ordered = [...shares].sort((a, b) => b.pct - a.pct || a.projectId.localeCompare(b.projectId))
  const parts = ordered.map((s) => ({ projectId: s.projectId, usd: cents((amount * s.pct) / 100) }))
  if (parts.length > 0) {
    const rest = parts.slice(1).reduce((t, p) => t + p.usd, 0)
    parts[0]!.usd = cents(amount - rest)
  }
  return parts
}

export async function estimateAssignment(
  tx: Tx,
  input: EstimateInput,
  clock: { at: string; today: string },
  floor: string,
  standing: AmountStanding,
): Promise<Estimate> {
  const covered = coveredPeopleSql(input.people, input.units)
  const [n] = await tx.execute<{ n: number }>(sql`SELECT COUNT(*)::int AS n FROM (${covered}) c`)
  const coveredCount = Number(n?.n ?? 0)
  const lastDay = input.toDay !== null && input.toDay < clock.today ? input.toDay : clock.today
  const closed = await tx.execute<{ m: string }>(sql`
    SELECT to_char(period_month, 'YYYY-MM') AS m FROM reporting_snapshot
     WHERE closed_at IS NOT NULL
       AND period_month >= date_trunc('month', ${input.fromDay}::date)::date
       AND period_month <= ${lastDay}::date
     ORDER BY period_month`)
  const base = {
    asOf: clock.at,
    coveredCount,
    closedMonths: [...closed].map((r) => r.m),
    earliestDay: floor,
  }
  const amountsShown = standing === 'grant' || (standing === 'none' && coveredCount >= SMALL_GROUP_MIN)
  if (!amountsShown || input.fromDay > lastDay) {
    const zero = amountsShown ? 0 : null
    return {
      ...base,
      amountsShown,
      wouldCount: amountsShown ? input.shares.map((s) => ({ projectId: s.projectId, usd: 0 })) : null,
      staysTagged: zero,
      staysDefault: zero,
      staysAssigned: zero,
      frozen: zero,
      noPriceTools: [],
      month: amountsShown ? { moves: 0, alreadyOn: new Map() } : null,
    }
  }
  const own = input.assignmentId ? sql`r.assignment_id = ${input.assignmentId}::uuid` : sql`FALSE`
  const tools = input.tools === null ? sql`TRUE` : sql`r.tool = ANY(${sql.param(input.tools)}::text[])`
  const rows = await tx.execute<{ k: string; on_project: string | null; tool: string; usd: string; usd_month: string }>(sql`
    WITH cov AS (${covered})
    SELECT CASE
             WHEN r.basis IN ('own-tag', 'before-basis') THEN 'tagged'
             WHEN r.basis = 'own-default' THEN 'default'
             WHEN r.basis = 'assigned' AND r.day <= project_ended_day(r.project_id) THEN 'frozen'
             WHEN r.basis <> 'assigned' OR ${own} THEN 'moves'
             WHEN COALESCE((SELECT MAX(m.rank) FROM usage_assignment_member m
                             WHERE m.assignment_id = r.assignment_id AND m.teammate_id = r.teammate_id), 0) >= cov.rank
               THEN 'assigned'
             ELSE 'moves'
           END AS k,
           CASE WHEN r.basis = 'assigned' THEN r.project_id::text END AS on_project,
           r.tool,
           SUM(r.cost_usd)::text AS usd,
           COALESCE(SUM(r.cost_usd) FILTER (
             WHERE r.day >= date_trunc('month', ${clock.today}::date)::date), 0)::text AS usd_month
      FROM ${rollupLive} r
      JOIN cov ON cov.id = r.teammate_id
     WHERE r.day BETWEEN ${input.fromDay}::date AND ${lastDay}::date AND ${tools}
     GROUP BY 1, 2, 3`)
  const sum = new Map<string, number>()
  let monthMoves = 0
  const alreadyOn = new Map<string, number>()
  const movesByTool = new Map<string, number>()
  for (const r of rows) {
    sum.set(r.k, (sum.get(r.k) ?? 0) + Number(r.usd))
    if (r.k !== 'moves') continue
    movesByTool.set(r.tool, (movesByTool.get(r.tool) ?? 0) + Number(r.usd))
    monthMoves += Number(r.usd_month)
    if (r.on_project !== null) alreadyOn.set(r.on_project, (alreadyOn.get(r.on_project) ?? 0) + Number(r.usd_month))
  }
  const moves = sum.get('moves') ?? 0
  return {
    ...base,
    amountsShown,
    wouldCount: splitByShares(moves, input.shares),
    month: { moves: monthMoves, alreadyOn },
    staysTagged: cents(sum.get('tagged') ?? 0),
    staysDefault: cents(sum.get('default') ?? 0),
    staysAssigned: cents(sum.get('assigned') ?? 0),
    frozen: cents(sum.get('frozen') ?? 0),
    noPriceTools: [...movesByTool].filter(([, usd]) => usd === 0).map(([tool]) => tool).sort(),
  }
}
