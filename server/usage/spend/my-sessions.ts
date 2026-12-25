// why(invariant): one person's work, item by item (a session, a provider day, a Microsoft 365 session), split the way the usage lane splits it, so the items of a month add up to the month. The list, the sort page, the checked mark and the header count all read it here.
import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { PROVIDER_CAPABILITIES } from '../../../shared/usage/provider-capabilities'
import type { WorkSource } from '../../../shared/work/stretch'
import { shiftUtcDay, utcMonthStartInstant, type ServerClock } from '../../../shared/reports/clock'
import type { CopilotSurface } from '../../../shared/usage/copilot-surface'
import { hasAmountSql, M365_TOOL, m365RowVisibleSql } from '../../m365/people'
import { m365SessionCostSql, m365SessionUsableSql } from '../../m365/sessions'
import { endedProjectExpr } from '../../db/project-predicates'
import { sessionKeyRowsSql } from '../activity-list'
import { activityLabel } from '../activity-key'
import { codexMissingRate } from '../codex-pricing'
import { teammateRowsSql } from '../complete-spend'
import { ladderEndedProjectSql, ladderSharesSql, onLadderSql } from '../ladder'
import { m365UnpricedMonthSql } from '../m365-lane'
import { resolveClosedWindowGates, resolveRollupCoverage } from '../rollup-gate'
import { resolveSessionHistoryGate, sessionHistoryGateFor, sessionRowsSql, unansweredHistoryRowsSql } from '../session-rows'
import { surfaceOf } from '../untagged-worklist'
import type { MySessionRow } from '../../../shared/schemas/my-month'
import { WORKLIST_LIST_LIMIT } from '../../../shared/schemas/worklist'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export type ItemSource = MySessionRow['source']

// why(invariant): `assigned` and `own-default` are the ladder's, `none` is money nothing places; the rest is the row's own project and how it got it.
export type PartBy = 'person' | 'repo' | 'default' | 'assignment' | 'unknown' | 'none'

export interface Part {
  day: string
  tool: string
  projectId: string | null
  by: PartBy
  kind: string | null
  usd: number
  // why(invariant): the kind is the row's own, not an assignment's or the code review default.
  ownKind: boolean
  // why(invariant): money nobody can move to another project any more: it is on an ended project, or an ended project's rule left this remainder.
  frozen: boolean
}

export interface WorkItem {
  source: ItemSource
  id: string
  parts: Part[]
  // why(invariant): the provider's usage with no record to label (a surface that cannot be tagged, a person who has never signed in).
  noRecord: boolean
  // why(invariant): the sessions of a day whose records are archived; only the day's totals are kept.
  keptAsTotal?: true
  firstEvent: string | null
  lastEvent: string | null
  instanceId: string | null
  surface?: CopilotSurface
  models: string[]
  unpriced: boolean
  dismissed: boolean
}

export interface ProjectFact {
  code: string
  name: string
  ended: boolean
}

export interface SessionLabelFacts {
  projectId: string | null
  activity: string | null
  noProject: boolean
  dismissed: boolean
}

export interface MyWork {
  monthStartDay: string
  monthEndDay: string
  items: WorkItem[]
  projects: Map<string, ProjectFact>
  // why(invariant): the projects the person can put usage on today: a current membership, or an assignment that covers them.
  usable: Set<string>
  labels: Map<string, string>
  archivedThrough: string | null
  assignments: Map<string, SessionLabelFacts>
  stretches: Map<string, Array<{ kind: string; source: WorkSource }>>
  reviews: Map<string, { checkedLabels: string | null }>
}

export const itemKey = (i: { source: ItemSource; id: string }): string => `${i.source}:${i.id}`

const REVIEW = PROVIDER_CAPABILITIES['copilot-code-review']

const PERSON_BASES = new Set(['person-tag', 'person-none'])
export const REPO_BASES: ReadonlySet<string> = new Set(['repo-claim', 'repo-binding', 'launch', 'session-fallback'])

function byOf(basis: string | null, projectId: string | null): PartBy {
  if (basis !== null && PERSON_BASES.has(basis)) return 'person'
  if (projectId === null) return 'none'
  if (basis !== null && REPO_BASES.has(basis)) return 'repo'
  if (basis === 'default-project') return 'default'
  return 'unknown'
}

interface Share {
  p: string | null
  pct: number
  b: string | null
  a: string | null
  e: boolean
}

interface Cell {
  day: string
  tool: string
  project_id: string | null
  project_basis: string | null
  activity: string | null
  usd: number
  shares: Share[] | null
  ladder_ended: string | null
  ended: boolean
  reviewable: boolean
}

const kindKey = (raw: string | null): string | null => raw?.trim().toLowerCase() || null

// why(invariant): the lane's own split: a row with a project keeps it whole; a row on the ladder goes to its live shares and the rest to no project, and an assignment's kind of work fills only a row that has none. Unlabelled measured code review counts as review only where it is on a project, as spendByActivity reads it.
function partsOf(c: Cell): Part[] {
  const own = kindKey(c.activity)
  const dflt = c.reviewable ? kindKey(REVIEW.defaultActivity) : null
  const part = (projectId: string | null, by: PartBy, kind: string | null, usd: number, frozen: boolean): Part => ({
    day: c.day, tool: c.tool, projectId, by, kind, usd, frozen, ownKind: own !== null,
  })
  if (c.project_id !== null || c.project_basis === 'person-none') {
    return [part(c.project_id, byOf(c.project_basis, c.project_id), own ?? (c.project_id ? dflt : null), c.usd, c.ended)]
  }
  const shares = c.shares ?? []
  const out = shares.map((s) =>
    part(s.p, s.b === 'own-default' ? 'default' : 'assignment', own ?? kindKey(s.a) ?? (s.p ? dflt : null), (c.usd * s.pct) / 100, s.e),
  )
  const rest = 100 - shares.reduce((a, s) => a + s.pct, 0)
  if (rest > 0 || out.length === 0) out.push(part(null, 'none', own, (c.usd * rest) / 100, rest < 100 && c.ladder_ended !== null))
  return out
}

// why(invariant): what waits is on no project at all, as hasProjectAnswer reads the item, so a share of it on a project is an answer. The header count and the older usage the lists add both ask it here, before any limit.
const unplacedSql = (teammate: SQL, tool: SQL, day: SQL): SQL => sql`
  NOT EXISTS (SELECT 1 FROM ${ladderSharesSql(teammate, tool, day)} sh WHERE sh.live AND sh.project_id IS NOT NULL)`

const notSetAsideSql = (teammate: SQL, conv: SQL): SQL => sql`
  NOT EXISTS (SELECT 1 FROM session_assignment sa WHERE sa.teammate_id = ${teammate} AND sa.claude_session_id = ${conv} AND sa.dismissed_at IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM session_quarantine sq WHERE sq.teammate_id = ${teammate} AND sq.conversation_id = ${conv}
                     AND sq.resolved_at IS NULL AND sq.reason = 'api-uncorroborated')`

const ladderColumns = (teammate: SQL, projectId: SQL, basis: SQL, tool: SQL, day: SQL): SQL => sql`
  CASE WHEN ${onLadderSql(projectId, basis)} THEN
    (SELECT jsonb_agg(jsonb_build_object('p', sh.project_id, 'pct', sh.pct, 'b', sh.basis, 'a', sh.activity, 'e', sh.ended))
       FROM ${ladderSharesSql(teammate, tool, day)} sh WHERE sh.live)
  END AS shares,
  CASE WHEN ${onLadderSql(projectId, basis)} THEN ${ladderEndedProjectSql(teammate, tool, day)} END AS ladder_ended,
  COALESCE((SELECT ${endedProjectExpr('px')} FROM project px WHERE px.id = ${projectId}), FALSE) AS ended`

interface SessionCellRow extends Record<string, unknown>, Omit<Cell, 'usd' | 'reviewable'> {
  conv: string
  cost_usd: string
  first_event: string
  last_event: string
  instance_id: string | null
}

const INSTANT = sql.raw(`'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`)

function sessionCellsSql(teammateId: string, rows: SQL): SQL {
  const teammate = sql`${teammateId}::uuid`
  return sql`
    SELECT c.conv, c.day::text AS day, c.tool, c.project_id::text AS project_id, c.project_basis, c.activity,
           c.cost_usd::text AS cost_usd, c.instance_id,
           to_char(c.first_event AT TIME ZONE 'UTC', ${INSTANT}) AS first_event,
           to_char(c.last_event AT TIME ZONE 'UTC', ${INSTANT}) AS last_event,
           ${ladderColumns(teammate, sql`c.project_id`, sql`c.project_basis`, sql`c.tool`, sql`c.day`)}
      FROM (${rows}) c
     WHERE NOT EXISTS (
       SELECT 1 FROM session_quarantine sq
        WHERE sq.teammate_id = ${teammate} AND sq.conversation_id = c.conv
          AND sq.resolved_at IS NULL AND sq.reason = 'api-uncorroborated')`
}

export interface DayPick {
  teammateId: string
  from: string
  to: string
  // why(invariant): an item named by id is read whatever its day; `older` asks only for usage still waiting before the month, newest first, as the worklist does.
  ids?: string[]
  older?: boolean
}

function dayRowsSql(p: DayPick): SQL {
  const teammate = sql`${p.teammateId}::uuid`
  const where = p.ids
    ? sql`uu.id = ANY(${sql.param(p.ids)}::text[]::uuid[])`
    : p.older
      ? sql`uu.day < ${p.from}::date AND uu.project_id IS NULL AND uu.dismissed_at IS NULL AND uu.project_basis IS DISTINCT FROM 'person-none'
          AND ${unplacedSql(teammate, sql`uu.tool`, sql`uu.day`)}`
      : sql`uu.day >= ${p.from}::date AND uu.day <= ${p.to}::date`
  return sql`
    SELECT uu.id::text AS id, uu.day::text AS day, uu.tool, uu.project_id::text AS project_id, uu.project_basis,
           uu.activity, uu.cost_usd::text AS cost_usd, uu.surface, uu.surfaces_used,
           uu.dismissed_at IS NOT NULL AS dismissed,
           CASE WHEN uu.tool = ${M365_TOOL} THEN ${m365UnpricedMonthSql(sql`uu.day`, sql`uu.credits`)} IS NOT NULL
                ELSE uu.cost_usd = 0 AND ${hasAmountSql(sql`uu`)} END AS unpriced,
           (uu.tool = ${REVIEW.tools[0]!} AND uu.surface = ${REVIEW.surface!} AND NOT uu.pre_surface_split
              AND NOT EXISTS (SELECT 1 FROM v_copilot_surface_daily v
                               WHERE v.teammate_id = uu.teammate_id AND v.day = uu.day AND v.tool = uu.tool
                                 AND v.surfaces_used IS NOT NULL)) AS reviewable,
           (SELECT array_agg(m.model ORDER BY m.cost_usd DESC, m.model)
              FROM unaccounted_usage_model m WHERE m.unaccounted_usage_id = uu.id) AS models,
           ${ladderColumns(teammate, sql`uu.project_id`, sql`uu.project_basis`, sql`uu.tool`, sql`uu.day`)}
      FROM unaccounted_usage uu
     WHERE uu.teammate_id = ${teammate} AND ${where}
       AND (uu.cost_usd > 0 OR uu.tokens > 0 OR COALESCE(uu.credits, 0) > 0)
       AND ${m365RowVisibleSql(sql`uu.tool`)}
     ORDER BY uu.day DESC, uu.id DESC
     ${p.older ? sql`LIMIT ${WORKLIST_LIST_LIMIT}` : sql``}`
}

function m365RowsSql(p: DayPick): SQL {
  const teammate = sql`${p.teammateId}::uuid`
  const tool = sql`${M365_TOOL}::text`
  const where = p.ids
    ? sql`s.id = ANY(${sql.param(p.ids)}::text[]::uuid[])`
    : p.older
      ? sql`s.day < ${p.from}::date AND s.project_id IS NULL AND s.dismissed_at IS NULL AND s.project_basis IS DISTINCT FROM 'person-none'
          AND ${unplacedSql(teammate, tool, sql`s.day`)}`
      : sql`s.day >= ${p.from}::date AND s.day <= ${p.to}::date`
  return sql`
    SELECT s.id::text AS id, s.day::text AS day, ${tool} AS tool, s.project_id::text AS project_id, s.project_basis,
           s.activity, ${m365SessionCostSql(sql`s`)}::text AS cost_usd,
           s.dismissed_at IS NOT NULL AS dismissed,
           ${m365UnpricedMonthSql(sql`s.day`, sql`s.credits`)} IS NOT NULL AS unpriced,
           to_char(s.first_at AT TIME ZONE 'UTC', ${INSTANT}) AS first_event,
           to_char(s.last_at AT TIME ZONE 'UTC', ${INSTANT}) AS last_event,
           ${ladderColumns(teammate, sql`s.project_id`, sql`s.project_basis`, tool, sql`s.day`)}
      FROM m365_session s
     WHERE s.teammate_id = ${teammate} AND ${where} AND ${m365SessionUsableSql(sql`s`)}
     ORDER BY s.day DESC, s.id DESC
     ${p.older ? sql`LIMIT ${WORKLIST_LIST_LIMIT}` : sql``}`
}

interface DayRow extends Record<string, unknown>, Omit<Cell, 'usd' | 'reviewable'> {
  id: string
  cost_usd: string
  dismissed: boolean
  unpriced: boolean
  reviewable?: boolean
  surface?: CopilotSurface
  surfaces_used?: CopilotSurface[] | null
  models?: string[] | null
  first_event?: string | null
  last_event?: string | null
}

function dayItem(source: 'provider-day' | 'm365-session', r: DayRow): WorkItem {
  const shown = source === 'provider-day' ? surfaceOf({ tool: r.tool, surface: r.surface ?? 'interactive', surfaces_used: r.surfaces_used ?? null }) : {}
  return {
    source,
    id: r.id,
    parts: partsOf({ ...r, usd: Number(r.cost_usd), reviewable: r.reviewable === true }),
    noRecord: false,
    firstEvent: r.first_event ?? null,
    lastEvent: r.last_event ?? null,
    instanceId: null,
    ...(shown.surface ? { surface: shown.surface } : {}),
    models: r.models ?? [],
    unpriced: r.unpriced === true,
    dismissed: r.dismissed === true,
  }
}

function sessionItems(rows: readonly SessionCellRow[]): WorkItem[] {
  const byConv = new Map<string, WorkItem>()
  for (const r of rows) {
    let item = byConv.get(r.conv)
    if (!item) {
      item = {
        source: 'session', id: r.conv, parts: [], noRecord: false, firstEvent: r.first_event, lastEvent: r.last_event,
        instanceId: r.instance_id, models: [], unpriced: false, dismissed: false,
      }
      byConv.set(r.conv, item)
    }
    if (r.first_event < item.firstEvent!) item.firstEvent = r.first_event
    if (r.last_event > item.lastEvent!) item.lastEvent = r.last_event
    item.parts.push(...partsOf({ ...r, usd: Number(r.cost_usd), reviewable: false }))
  }
  return [...byConv.values()]
}

interface Window {
  startIso: string
  endIso: string
}

export function monthWindow(month: string, clock: ServerClock): Window {
  const start = new Date(`${month}-01T00:00:00.000Z`)
  const next = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1)).toISOString()
  const startIso = start.toISOString()
  const endIso = next < clock.now ? next : clock.now
  return { startIso, endIso: endIso < startIso ? startIso : endIso }
}

interface Facts extends Record<string, unknown> {
  assignments: Array<{ id: string; p: string | null; a: string | null; none: boolean; dismissed: boolean }> | null
  stretches: Array<{ id: string; a: string; s: WorkSource }> | null
  reviews: Array<{ source: ItemSource; id: string; labels: string | null }> | null
  models: Array<{ id: string; m: string[] }> | null
  projects: Array<{ id: string; code: string; name: string; ended: boolean }> | null
  usable: string[] | null
  labels: Array<{ k: string; l: string }> | null
  recorded: string[] | null
  unpriced: string[] | null
  archived_through: string | null
}

const modelsSql = (teammate: SQL, convs: string[], deviceKeys: string[]): SQL => sql`
      (SELECT jsonb_agg(jsonb_build_object('id', m.id, 'm', m.models))
         FROM (SELECT d.id, array_agg(d.model ORDER BY d.model) AS models
                 FROM (SELECT DISTINCT ar.claude_session_id AS id, ar.model FROM attribution_record ar
                        WHERE ar.teammate_id = ${teammate} AND ar.claude_session_id = ANY(${sql.param(convs)}::text[]) AND ar.model IS NOT NULL
                       UNION
                       SELECT DISTINCT ar.instance_id::text, ar.model FROM attribution_record ar
                        WHERE ar.teammate_id = ${teammate} AND ar.claude_session_id IS NULL AND ar.model IS NOT NULL
                          AND ar.instance_id = ANY(${sql.param(deviceKeys)}::text[]::uuid[])) d
                GROUP BY d.id) m)`

const deviceKeysOf = (items: readonly WorkItem[]): string[] => items.filter((i) => i.source === 'session' && i.id === i.instanceId).map((i) => i.id)

// why(perf): naming a session's models reads all its records, so a month's list asks it for the sessions it shows and the sort page never does.
export async function nameModels(tx: Tx, teammateId: string, items: readonly WorkItem[]): Promise<void> {
  const sessions = items.filter((i) => i.source === 'session')
  if (sessions.length === 0) return
  const [row] = [
    ...(await tx.execute<Pick<Facts, 'models'>>(sql`
      SELECT ${modelsSql(sql`${teammateId}::uuid`, sessions.map((i) => i.id), deviceKeysOf(sessions))} AS models`)),
  ]
  const models = new Map((row?.models ?? []).map((m) => [m.id, m.m]))
  for (const i of sessions) i.models = models.get(i.id) ?? []
}

function factsSql(teammateId: string, convs: string[], longer: string[], deviceKeys: string[], ids: string[], projects: string[], kinds: string[], at: string, withModels: boolean): SQL {
  const teammate = sql`${teammateId}::uuid`
  const c = sql`${sql.param(convs)}::text[]`
  const models = withModels ? modelsSql(teammate, convs, deviceKeys) : sql`NULL::jsonb`
  return sql`
    SELECT
      (SELECT jsonb_agg(jsonb_build_object('id', sa.claude_session_id, 'p', sa.project_id, 'a', sa.activity,
                                           'none', sa.no_project, 'dismissed', sa.dismissed_at IS NOT NULL))
         FROM session_assignment sa WHERE sa.teammate_id = ${teammate} AND sa.claude_session_id = ANY(${c})) AS assignments,
      (SELECT jsonb_agg(jsonb_build_object('id', ws.claude_session_id, 'a', ws.activity, 's', ws.source))
         FROM work_stretch ws
        WHERE ws.teammate_id = ${teammate} AND ws.claude_session_id = ANY(${c}) AND ws.activity IS NOT NULL) AS stretches,
      ${models} AS models,
      (SELECT jsonb_agg(jsonb_build_object('source', r.source, 'id', r.item_id, 'labels', r.checked_labels))
         FROM session_review r WHERE r.teammate_id = ${teammate} AND r.item_id = ANY(${sql.param(ids)}::text[])
          AND r.checked_labels IS NOT NULL) AS reviews,
      (SELECT jsonb_agg(jsonb_build_object('id', p.id, 'code', p.code, 'name', p.display_name, 'ended', ${endedProjectExpr('p')}))
         FROM project p WHERE p.id = ANY(${sql.param(projects)}::text[]::uuid[])) AS projects,
      (SELECT jsonb_agg(u.id) FROM (
         SELECT pa.project_id AS id FROM project_assignment pa
          WHERE pa.teammate_id = ${teammate} AND pa.effective @> ${at}::timestamptz
         UNION
         SELECT s.project_id FROM usage_assignment a
           JOIN usage_assignment_share s ON s.assignment_id = a.id
           JOIN usage_assignment_member m ON m.assignment_id = a.id AND m.teammate_id = ${teammate}
          WHERE a.status = 'active' AND usage_placing()) u) AS usable,
      (SELECT jsonb_agg(jsonb_build_object('k', k.k, 'l', ${activityLabel(sql`k.k`)}))
         FROM unnest(${sql.param(kinds)}::text[]) AS k(k)) AS labels,
      (SELECT jsonb_agg(DISTINCT ar.claude_session_id) FROM attribution_record ar
        WHERE ar.teammate_id = ${teammate} AND ar.claude_session_id = ANY(${sql.param(deviceKeys)}::text[])) AS recorded,
      (SELECT jsonb_agg(DISTINCT ar.claude_session_id) FROM attribution_record ar
        WHERE ar.teammate_id = ${teammate} AND ar.claude_session_id = ANY(${sql.param(longer)}::text[]) AND ${codexMissingRate}) AS unpriced,
      (SELECT archived_through::text FROM provider_usage_archive_state WHERE id = 'singleton') AS archived_through`
}

export interface LoadOptions {
  month: string
  clock: ServerClock
  // why(invariant): also read the usage still waiting from before the month, as today's worklist does.
  olderWaiting?: boolean
  // why(invariant): read exactly these items, whatever their month, for a write that names them.
  only?: Array<{ source: ItemSource; id: string }>
}

const idsOf = (only: LoadOptions['only'], source: ItemSource): string[] =>
  (only ?? []).filter((i) => i.source === source).map((i) => i.id)

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// why(rbac): every read names the caller's own teammate_id in its SQL, so an id that is not theirs finds nothing.
export async function loadMyWork(tx: Tx, teammateId: string, opts: LoadOptions): Promise<MyWork> {
  const { month, clock, only } = opts
  const window = monthWindow(month, clock)
  const monthStartDay = `${month}-01`
  const monthEndDay = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10)
  const coverage = await resolveRollupCoverage(tx, clock.now, teammateId)
  const history = await sessionHistoryGateFor(tx, coverage, clock.now, teammateId, 'my-sessions')
  const [monthGate = null] = only ? [] : await resolveClosedWindowGates(tx, coverage, [window], clock.now, teammateId, ['my-sessions-month'])

  let keys: Array<{ id: string; legacy: boolean }>
  if (only) {
    const ids = idsOf(only, 'session')
    const uuids = ids.filter((id) => UUID.test(id))
    // why(perf): the legacy match (the key is the device's id) casts the column, so it is asked only for a key that is one of the person's devices.
    const devices = uuids.length
      ? new Set(
          [...(await tx.execute<{ id: string }>(sql`
            SELECT instance_id::text AS id FROM instance_attestation
             WHERE teammate_id = ${teammateId}::uuid AND instance_id = ANY(${sql.param(uuids)}::text[]::uuid[])`))].map((r) => r.id),
        )
      : new Set<string>()
    keys = ids.map((id) => ({ id, legacy: devices.has(id) }))
  } else {
    const older = opts.olderWaiting
      ? sql`
        UNION
        (SELECT o.conv, FALSE FROM (${unansweredHistoryRowsSql(teammateId, history, clock.now)}) o
          WHERE o.day < ${monthStartDay}::date AND o.conv IS DISTINCT FROM o.instance_id AND ${notSetAsideSql(sql`${teammateId}::uuid`, sql`o.conv`)}
          GROUP BY o.conv
         HAVING BOOL_AND(${unplacedSql(sql`${teammateId}::uuid`, sql`o.tool`, sql`o.day`)})
          ORDER BY MAX(o.last_event) DESC LIMIT ${WORKLIST_LIST_LIMIT})`
      : sql``
    keys = [
      ...(await tx.execute<{ id: string; legacy: boolean }>(sql`
        (SELECT c.conv AS id, BOOL_OR(c.conv = c.instance_id) AS legacy
           FROM (${sessionRowsSql({ teammateId, window, gate: monthGate })}) c GROUP BY c.conv)${older}`)),
    ]
  }

  const conv = [...new Set(keys.map((k) => k.id))]
  const sessionCells = conv.length
    ? [
        ...(await tx.execute<SessionCellRow>(
          sessionCellsSql(
            teammateId,
            sessionKeyRowsSql({ teammateId, ids: conv, legacyIds: keys.filter((k) => k.legacy).map((k) => k.id), history }),
          ),
        )),
      ]
    : []
  const items = sessionItems(sessionCells)

  const days: DayPick = { teammateId, from: monthStartDay, to: monthEndDay }
  const picks = (source: 'provider-day' | 'm365-session'): DayPick[] => {
    if (only) {
      const ids = idsOf(only, source).filter((id) => UUID.test(id))
      return ids.length ? [{ ...days, ids }] : []
    }
    return opts.olderWaiting ? [days, { ...days, older: true }] : [days]
  }
  for (const p of picks('provider-day')) {
    for (const r of await tx.execute<DayRow>(dayRowsSql(p))) items.push(dayItem('provider-day', r))
  }
  for (const p of picks('m365-session')) {
    for (const r of await tx.execute<DayRow>(m365RowsSql(p))) items.push(dayItem('m365-session', r))
  }

  let unpricedRecords = 0
  if (!only) {
    // why(invariant): usage the provider reports with no record of its own is in the month's total, so it is in the list, read from the same lane as the total.
    // why(invariant): so are sessions whose records are archived: the rollup keeps their day's total and nothing says which session it was.
    const lane = teammateRowsSql(teammateId, window, monthGate)
    const bareRow = sql`(u.usage_provenance = 'provider-usage' OR (u.usage_provenance = 'otel-emitted'
      AND u.ts_event < (SELECT las.archived_through FROM ledger_archive_state las WHERE las.id = 'singleton')))`
    const rows = await tx.execute<{ day: string; tool: string; project_id: string | null; basis: string | null; activity: string | null; from_sessions: boolean; usd: string; unpriced: string; bare_unpriced: boolean; models: string[] | null }>(sql`
      SELECT (u.ts_event AT TIME ZONE 'UTC')::date::text AS day, u.tool, u.project_id::text AS project_id, u.basis, u.activity,
             u.usage_provenance = 'otel-emitted' AS from_sessions,
             COALESCE(SUM(u.cost_usd) FILTER (WHERE ${bareRow}), 0)::text AS usd,
             COALESCE(SUM(u.unpriced_records), 0)::text AS unpriced,
             BOOL_OR(${bareRow} AND (u.unpriced_records > 0 OR (u.tool = ${M365_TOOL}
               AND ${m365UnpricedMonthSql(sql`(u.ts_event AT TIME ZONE 'UTC')::date`, sql`u.credits`)} IS NOT NULL))) AS bare_unpriced,
             array_agg(DISTINCT u.model) FILTER (WHERE ${bareRow} AND u.model IS NOT NULL) AS models
        FROM ${lane.rows} u
       WHERE ${lane.where}
         AND (${bareRow} OR u.unpriced_records > 0)
       GROUP BY 1, 2, 3, 4, 5, 6`)
    const bare = new Map<string, WorkItem>()
    // why(invariant): a record that arrived after its day was archived is listed as its session, so it leaves the day's kept total.
    const cellKey = (day: string, tool: string, projectId: string | null) => `${day}:${tool}:${projectId ?? ''}`
    const listed = new Map<string, number>()
    for (const p of items.flatMap((i) => (i.source === 'session' ? i.parts : []))) {
      const key = cellKey(p.day, p.tool, p.projectId)
      listed.set(key, (listed.get(key) ?? 0) + p.usd)
    }
    const beyondListed = (r: { day: string; tool: string; project_id: string | null; usd: string; from_sessions: boolean }): number => {
      if (!r.from_sessions) return Number(r.usd)
      const key = cellKey(r.day, r.tool, r.project_id)
      const seen = Math.min(Number(r.usd), listed.get(key) ?? 0)
      listed.set(key, (listed.get(key) ?? 0) - seen)
      return Math.round((Number(r.usd) - seen) * 1e6) / 1e6
    }
    for (const r of rows) {
      unpricedRecords += Number(r.unpriced)
      const usd = beyondListed(r)
      if (usd === 0 && !r.bare_unpriced) continue
      const id = `lane:${r.day}:${r.tool}${r.from_sessions ? ':sessions' : ''}`
      let item = bare.get(id)
      if (!item) {
        item = { source: 'provider-day', id, parts: [], noRecord: true, firstEvent: null, lastEvent: null, instanceId: null, models: [], unpriced: false, dismissed: false, ...(r.from_sessions ? { keptAsTotal: true as const } : {}) }
        bare.set(id, item)
      }
      item.models = [...new Set([...item.models, ...(r.models ?? [])])].sort()
      if (r.bare_unpriced) item.unpriced = true
      item.parts.push({
        day: r.day, tool: r.tool, projectId: r.project_id, kind: kindKey(r.activity), ownKind: false, usd, frozen: false,
        by: r.basis === 'assigned' ? 'assignment' : r.basis === 'own-default' ? 'default' : 'none',
      })
    }
    items.push(...bare.values())
  }

  // why(perf): only a ledger read says which session holds usage with no price, so it is asked only when the month holds some.
  if (unpricedRecords > 0) {
    const flagged = await tx.execute<{ id: string }>(sql`
      SELECT DISTINCT COALESCE(ar.claude_session_id, ar.instance_id::text) AS id
        FROM attribution_record ar
       WHERE ar.teammate_id = ${teammateId}::uuid
         AND ar.ts_event >= ${window.startIso}::timestamptz AND ar.ts_event < ${window.endIso}::timestamptz
         AND ${codexMissingRate}`)
    const set = new Set([...flagged].map((r) => r.id))
    for (const i of items) if (i.source === 'session' && set.has(i.id)) i.unpriced = true
  }

  const all = items.flatMap((i) => i.parts)
  const projectIds = [...new Set(all.flatMap((p) => (p.projectId ? [p.projectId] : [])))]
  const kinds = [...new Set([...all.flatMap((p) => (p.kind ? [p.kind] : [])), kindKey(REVIEW.defaultActivity)!])]
  const deviceKeys = deviceKeysOf(items)
  // why(invariant): a session that also ran in another month states its whole amount too, so usage with no price there counts as well.
  const longer = items.filter((i) => i.source === 'session' && i.parts.some((p) => p.day < monthStartDay || p.day > monthEndDay)).map((i) => i.id)
  const [facts] = [
    ...(await tx.execute<Facts>(factsSql(teammateId, conv, longer, deviceKeys, items.map((i) => i.id), projectIds, kinds, clock.now, only !== undefined))),
  ]
  const assignments = new Map(
    (facts?.assignments ?? []).map((a) => [a.id, { projectId: a.p, activity: a.a, noProject: a.none, dismissed: a.dismissed }]),
  )
  const models = new Map((facts?.models ?? []).map((m) => [m.id, m.m]))
  // why(invariant): usage that names no conversation is listed under its device's id, and the tagging write finds a session only by its conversation id, so it cannot be changed.
  const recorded = new Set(facts?.recorded ?? [])
  for (const i of items) if (deviceKeys.includes(i.id) && i.source === 'session' && !recorded.has(i.id)) i.noRecord = true
  const lacksPrice = new Set(facts?.unpriced ?? [])
  for (const i of items) {
    if (i.source !== 'session') continue
    if (lacksPrice.has(i.id)) i.unpriced = true
    if (assignments.get(i.id)?.dismissed) i.dismissed = true
    i.models = models.get(i.id) ?? []
  }
  const stretches = new Map<string, Array<{ kind: string; source: WorkSource }>>()
  for (const s of facts?.stretches ?? []) {
    const list = stretches.get(s.id) ?? []
    list.push({ kind: s.a.trim().toLowerCase(), source: s.s })
    stretches.set(s.id, list)
  }
  return {
    monthStartDay,
    monthEndDay,
    items,
    projects: new Map((facts?.projects ?? []).map((p) => [p.id, { code: p.code, name: p.name, ended: p.ended }])),
    usable: new Set(facts?.usable ?? []),
    labels: new Map((facts?.labels ?? []).map((l) => [l.k, l.l])),
    archivedThrough: facts?.archived_through ?? null,
    assignments,
    stretches,
    reviews: new Map((facts?.reviews ?? []).map((r) => [itemKey(r), { checkedLabels: r.labels }])),
  }
}

// why(invariant): taken before an item is read to decide on it, so what was decided on cannot be written by another request before this one commits.
export async function lockRecordRows(tx: Tx, teammateId: string, refs: ReadonlyArray<{ source: ItemSource; id: string }>): Promise<void> {
  const tables = [['provider-day', sql`unaccounted_usage`], ['m365-session', sql`m365_session`]] as const
  for (const [source, table] of tables) {
    const ids = idsOf([...refs], source).filter((id) => UUID.test(id))
    if (ids.length === 0) continue
    await tx.execute(sql`SELECT 1 FROM ${table} WHERE teammate_id = ${teammateId}::uuid AND id = ANY(${sql.param(ids)}::uuid[]) ORDER BY id FOR UPDATE`)
  }
}

export const SORT_COUNT_CAP = 99

// why(perf): the header asks this on every page, so it counts items waiting for a project with one aggregate and stops at the cap; building the groups reads the whole month.
export async function countWaitingForProject(tx: Tx, teammateId: string, clock: ServerClock): Promise<number> {
  const teammate = sql`${teammateId}::uuid`
  const from = utcMonthStartInstant(shiftUtcDay(`${clock.today.slice(0, 7)}-01`, -1))
  const fromDay = from.slice(0, 10)
  const history = await resolveSessionHistoryGate(tx, clock.now, teammateId, 'sort-count')
  // why(perf): the daily rows carry no price flag, so the ledger is asked by session, and only for one that adds up to nothing.
  const unpriced = sql`(SELECT 1 FROM attribution_record ar
             WHERE ar.claude_session_id = o.conv AND ar.teammate_id = ${teammate} AND ar.ts_event >= ${from}::timestamptz AND ${codexMissingRate} LIMIT 1) IS NOT NULL`
  const [row] = [
    ...(await tx.execute<{ n: string }>(sql`
      SELECT (
        (SELECT COUNT(*) FROM (
          SELECT o.conv FROM (${unansweredHistoryRowsSql(teammateId, history, clock.now)}) o
           WHERE o.day >= ${fromDay}::date AND o.conv IS DISTINCT FROM o.instance_id AND ${notSetAsideSql(teammate, sql`o.conv`)}
           GROUP BY o.conv
          HAVING BOOL_AND(${unplacedSql(teammate, sql`o.tool`, sql`o.day`)}) AND (SUM(o.cost_usd) > 0 OR ${unpriced})
           LIMIT ${SORT_COUNT_CAP}) s)
        + (SELECT COUNT(*) FROM (
          SELECT 1 FROM unaccounted_usage uu
           WHERE uu.teammate_id = ${teammate} AND uu.day >= ${fromDay}::date AND uu.project_id IS NULL AND uu.dismissed_at IS NULL
             AND uu.project_basis IS DISTINCT FROM 'person-none' AND ${hasAmountSql(sql`uu`)} AND ${m365RowVisibleSql(sql`uu.tool`)}
             AND ${unplacedSql(teammate, sql`uu.tool`, sql`uu.day`)}
           LIMIT ${SORT_COUNT_CAP}) d)
        + (SELECT COUNT(*) FROM (
          SELECT 1 FROM m365_session s
           WHERE s.teammate_id = ${teammate} AND s.day >= ${fromDay}::date AND s.project_id IS NULL AND s.dismissed_at IS NULL
             AND s.project_basis IS DISTINCT FROM 'person-none' AND ${m365SessionUsableSql(sql`s`)}
             AND ${unplacedSql(teammate, sql`${M365_TOOL}::text`, sql`s.day`)}
           LIMIT ${SORT_COUNT_CAP}) m)
      )::text AS n`)),
  ]
  return Math.min(Number(row?.n ?? 0), SORT_COUNT_CAP)
}
