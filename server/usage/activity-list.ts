import { CODEX_TOOL } from '../../shared/usage/openai-surface'
import { codexEstimatedUsd, codexMissingRate, codexNativeUsd, codexPricing } from './codex-pricing'
import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { z } from 'zod'
import { conversationKeyExpr } from '../db/conversation-key'
import { endedProjectExpr } from '../db/project-predicates'
import { timePhase } from '../observability/request-timing'
import { breakdownFields, fetchBreakdownCells, groupCells } from './breakdowns'
import {
  isRealUtcDay,
  type ActivityFilters,
  type ActivityM365SessionRow,
  type ActivityProviderDayRow,
  type ActivityRow,
  type ActivitySessionRow,
} from '../../shared/schemas/activity'
import { notQuarantinedSql } from './session-economics'
import { ownDeviceNames } from '../utils/device-names'
import { countsTowardsKey, countsTowardsStatement, fetchCountsTowards, type CountsTowardsPartRow } from './counts-towards'
import { ladderSharesSql, onLadderSql, unplacedMoneyShareSql } from './ladder'
import { M365_TOOL, m365RowVisibleSql } from '../m365/people'
import { m365SessionCostSql, m365SessionUsableSql } from '../m365/sessions'
import { m365UnpricedMonthSql } from './m365-lane'
import { m365IncompleteNote } from '../../shared/usage/microsoft-surface'
import type { CopilotSurface } from '../../shared/usage/copilot-surface'
import { surfaceOf } from './untagged-worklist'
import { ABOVE_ARCHIVE, type SessionHistoryGate } from './session-rows'
import { splitBounds } from './rollup-gate'
import { shiftUtcDay } from '../../shared/reports/clock'
import { USAGE_DAY_WINDOW_MINUTES } from '../../shared/schemas/usage-day'

function incompleteOf(r: { unpriced_month?: string | null }): { dollars_incomplete?: string } {
  const note = m365IncompleteNote(r.unpriced_month ? [r.unpriced_month] : [])
  return note ? { dollars_incomplete: note } : {}
}

type Tx = PostgresJsDatabase<Record<string, unknown>>

const RANK_SESSION = 1
const RANK_PROVIDER_DAY = 0
const RANK_M365_SESSION = 2

const TS_FORMAT = sql.raw(`'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`)

export interface ActivityCursor {
  day: string
  rank: number
  ts: string
  id: string
}

const CursorTuple = z.tuple([
  z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isRealUtcDay),
  z.number().int().min(0).max(RANK_M365_SESSION),
  z.string().max(64),
  z.string().max(256),
])

export function encodeActivityCursor(c: ActivityCursor): string {
  return Buffer.from(JSON.stringify([c.day, c.rank, c.ts, c.id]), 'utf8').toString('base64url')
}

export function decodeActivityCursor(raw: string): ActivityCursor | null {
  try {
    const parsed = CursorTuple.safeParse(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')))
    if (!parsed.success) return null
    const [day, rank, ts, id] = parsed.data
    return { day, rank, ts, id }
  } catch {
    return null
  }
}

function keysetPredicate(dayExpr: SQL, rank: number, tsExpr: SQL, idExpr: SQL, c: ActivityCursor): SQL {
  return sql`(${dayExpr}, ${sql.raw(String(rank))}::int, ${tsExpr}, ${idExpr})
             < (${c.day}::date, ${c.rank}::int, ${c.ts}::text, ${c.id}::text)`
}

interface UnionRow extends Record<string, unknown> {
  kind: string
  id: string
  sort_day: string
  sort_rank: number
  sort_ts: string
  day: string
  tool: string
  project_id: string | null
  project_code: string | null
  project_display_name: string | null
  activity: string | null
  tokens: string | null
  cost_usd: string
  attributed: boolean
  ts_last: string | null
  ts_first: string | null
  instance_id: string | null
  partly_ended: boolean | null
  ended_project_code: string | null
  dismissed: boolean | null
  credits?: string | null
  openai_credits?: string | null
  unpriced_month?: string | null
  surface?: CopilotSurface
  surfaces_used?: CopilotSurface[] | null
}

interface SessionKeys {
  ids: string[]
  legacyIds: string[]
}

function sessionWhere(teammateId: string, f: ActivityFilters): SQL[] {
  const where: SQL[] = [sql`ar.teammate_id = ${teammateId}::uuid`]
  if (f.tool) where.push(sql`ar.tool = ${f.tool}`)
  return where
}

function asksPlacement(f: ActivityFilters): boolean {
  return Boolean(f.project) || f.tagged === 'tagged' || f.tagged === 'untagged'
}

async function rankResolvedSessionKeys(
  tx: Tx,
  teammateId: string,
  f: ActivityFilters,
  c: ActivityCursor | null,
  n: number,
): Promise<{ id: string; legacy: boolean }[]> {
  const key = conversationKeyExpr('ar')
  const cellDay = sql`(ar.ts_event AT TIME ZONE 'UTC')::date`
  const dayExpr = sql`(MAX(cl.ts_max) AT TIME ZONE 'UTC')::date`
  const tsExpr = sql`to_char(MAX(cl.ts_max) AT TIME ZONE 'UTC', ${TS_FORMAT})`
  const teammate = sql`${teammateId}::uuid`
  const unplaced = unplacedMoneyShareSql(teammate, sql`cl.tool`, sql`cl.day`, sql`NULL::text`)
  const onLadder = (test: SQL): SQL => sql`CASE WHEN cl.ladder THEN ${test} ELSE FALSE END`

  const having: SQL[] = []
  if (f.from) having.push(sql`${dayExpr} >= ${f.from}::date`)
  if (f.to) having.push(sql`${dayExpr} <= ${f.to}::date`)
  if (f.project) {
    const placedThere = sql`EXISTS (
      SELECT 1 FROM ${ladderSharesSql(teammate, sql`cl.tool`, sql`cl.day`)} sh
       WHERE sh.live AND sh.code = ${f.project})`
    having.push(sql`bool_or(cl.own_match OR ${onLadder(placedThere)})`)
  }
  if (f.tagged === 'tagged') having.push(sql`bool_or(cl.own OR ${onLadder(sql`${unplaced} < 1`)})`)
  if (f.tagged === 'untagged') having.push(sql`bool_or(cl.answered OR ${onLadder(sql`${unplaced} > 0`)})`)
  if (c) having.push(keysetPredicate(dayExpr, RANK_SESSION, tsExpr, sql`cl.id`, c))

  const rows = await tx.execute<{ id: string; legacy: boolean }>(sql`
    SELECT cl.id, bool_or(cl.legacy) AS legacy
    FROM (
      SELECT ${key} AS id, ar.tool AS tool, ${cellDay} AS day,
             bool_or(ar.claude_session_id IS NULL) AS legacy,
             MAX(ar.ts_event) AS ts_max,
             bool_or(ar.project_id IS NOT NULL) AS own,
             bool_or(ar.project_id IS NULL AND ar.project_basis IS NOT DISTINCT FROM 'person-none') AS answered,
             bool_or(${onLadderSql(sql`ar.project_id`, sql`ar.project_basis`)}) AS ladder
             ${f.project ? sql`, COALESCE(bool_or(p.code = ${f.project}), FALSE) AS own_match` : sql``}
      FROM attribution_record ar
      ${f.project ? sql`LEFT JOIN project p ON p.id = ar.project_id` : sql``}
      WHERE ${sql.join(sessionWhere(teammateId, f), sql` AND `)}
      GROUP BY ${key}, ar.tool, ${cellDay}
    ) cl
    GROUP BY cl.id
    ${having.length ? sql`HAVING ${sql.join(having, sql` AND `)}` : sql``}
    ORDER BY ${dayExpr} DESC, ${tsExpr} DESC, cl.id DESC
    LIMIT ${n}
  `)
  return [...rows]
}

async function rankSessionKeysSince(
  tx: Tx,
  teammateId: string,
  f: ActivityFilters,
  c: ActivityCursor | null,
  n: number,
  sinceDay: string | null,
): Promise<{ id: string; legacy: boolean }[]> {
  const key = conversationKeyExpr('ar')
  const dayExpr = sql`(MAX(ar.ts_event) AT TIME ZONE 'UTC')::date`
  const tsExpr = sql`to_char(MAX(ar.ts_event) AT TIME ZONE 'UTC', ${TS_FORMAT})`

  const where = sessionWhere(teammateId, f)
  if (sinceDay) where.push(sql`ar.ts_event >= ${sinceDay}::timestamptz`)

  const having: SQL[] = []
  if (f.from) having.push(sql`${dayExpr} >= ${f.from}::date`)
  if (f.to) having.push(sql`${dayExpr} <= ${f.to}::date`)
  if (f.project) having.push(sql`bool_or(p.code = ${f.project})`)
  if (f.tagged === 'tagged') having.push(sql`bool_or(ar.project_id IS NOT NULL)`)
  if (f.tagged === 'untagged') having.push(sql`bool_or(ar.project_id IS NULL)`)
  if (c) having.push(keysetPredicate(dayExpr, RANK_SESSION, tsExpr, key, c))

  const rows = await tx.execute<{ id: string; legacy: boolean }>(sql`
    SELECT ${key} AS id, bool_or(ar.claude_session_id IS NULL) AS legacy
    FROM attribution_record ar
    ${f.project ? sql`LEFT JOIN project p ON p.id = ar.project_id` : sql``}
    WHERE ${sql.join(where, sql` AND `)}
    GROUP BY ${key}
    ${having.length ? sql`HAVING ${sql.join(having, sql` AND `)}` : sql``}
    ORDER BY ${dayExpr} DESC, ${tsExpr} DESC, ${key} DESC
    LIMIT ${n}
  `)
  return [...rows]
}

const RECENT_WINDOW_DAYS = [3, 14, 56] as const

function minusDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10)
}

// why(perf): a window yielding a full page equals the unbounded read; project and tagged filters skip it because bool_or must see every row
async function rankSessionKeys(
  tx: Tx,
  teammateId: string,
  f: ActivityFilters,
  c: ActivityCursor | null,
  n: number,
  today: string | undefined,
  resolved: boolean,
): Promise<SessionKeys> {
  const needsWholeConversation = asksPlacement(f)
  let ranked: { id: string; legacy: boolean }[] | null = null
  if (resolved && needsWholeConversation) {
    ranked = await rankResolvedSessionKeys(tx, teammateId, f, c, n)
  } else if (today && !needsWholeConversation) {
    const anchor = [today, f.to, c?.day].filter((d): d is string => Boolean(d)).sort()[0]!
    for (const days of RECENT_WINDOW_DAYS) {
      const sinceDay = minusDays(anchor, days)
      const rows = await rankSessionKeysSince(tx, teammateId, f, c, n, sinceDay)
      if (rows.length >= n || (f.from && f.from >= sinceDay)) {
        ranked = rows
        break
      }
    }
  }
  ranked ??= await rankSessionKeysSince(tx, teammateId, f, c, n, null)
  return { ids: ranked.map((r) => r.id), legacyIds: ranked.filter((r) => r.legacy).map((r) => r.id) }
}

// why(perf): phase 2 reads the page's totals apart from fetchBreakdownCells; one folded statement measured slower than the two reads
export function sessionKeyRowsSql(opts: {
  teammateId: string
  ids: readonly string[]
  legacyIds: readonly string[]
  tool?: string
  history: SessionHistoryGate | null
}): SQL {
  const { teammateId, ids, legacyIds, tool, history } = opts
  const b = history?.gate && history.olderTrusted ? splitBounds(history.gate, history.window) : null
  if (!b || b.rollupTo === null) return keyedLedgerArm(teammateId, ids, legacyIds, tool, null)
  return sql`
    SELECT s.teammate_id, s.session_key AS conv, s.day, s.tool, s.project_id,
           s.project_basis, s.activity, s.cost_usd, s.tokens, s.record_count,
           s.first_event, s.last_event, s.instance_id
      FROM usage_session_daily s
     WHERE s.teammate_id = ${teammateId}::uuid
       AND s.session_key = ANY(${sql.param([...ids])}::text[])
       ${tool ? sql`AND s.tool = ${tool}` : sql``}
       AND s.day <= ${b.rollupTo}::date
       AND ${ABOVE_ARCHIVE}
    UNION ALL
    ${keyedLedgerArm(teammateId, ids, legacyIds, tool, b.liveFrom)}`
}

const BELOW_ARCHIVE = sql`ar.ts_event < (SELECT las.archived_through
      FROM ledger_archive_state las WHERE las.id = 'singleton')`

// why(perf): the keys go in as one array, which Postgres hashes; a list of parameters is compared one by one for every record read.
function sessionKeyMatch(ids: readonly string[], legacyIds: readonly string[]): SQL {
  // why(perf): the legacy arm is written only when a key is legacy; an OR with a cast arm cannot use the session index
  const legacyArm = legacyIds.length
    ? sql`OR (ar.claude_session_id IS NULL AND ar.instance_id::text = ANY(${sql.param([...legacyIds])}::text[]))`
    : sql``
  return sql`(ar.claude_session_id = ANY(${sql.param([...ids])}::text[]) ${legacyArm})`
}

function keyedLedgerArm(
  teammateId: string,
  ids: readonly string[],
  legacyIds: readonly string[],
  tool: string | undefined,
  fromIso: string | null,
  bounds?: { from: string; to: string },
): SQL {
  return sql`
    SELECT ar.teammate_id,
           COALESCE(ar.claude_session_id, ar.instance_id::text) AS conv,
           (ar.ts_event AT TIME ZONE 'UTC')::date AS day,
           ar.tool, ar.project_id,
           NULLIF(ar.project_basis, '') AS project_basis,
           NULLIF(ar.activity, '') AS activity,
           SUM(ar.cost_usd) AS cost_usd,
           SUM(ar.tokens)::bigint AS tokens,
           COUNT(*)::int AS record_count,
           MIN(ar.ts_event) AS first_event,
           MAX(ar.ts_event) AS last_event,
           MAX(ar.instance_id::text) AS instance_id
      FROM attribution_record ar
     WHERE ar.teammate_id = ${teammateId}::uuid
       AND ${sessionKeyMatch(ids, legacyIds)}
       ${tool ? sql`AND ar.tool = ${tool}` : sql``}
       ${fromIso ? sql`AND (ar.ts_event >= ${fromIso}::timestamptz OR ${BELOW_ARCHIVE})` : sql``}
       ${bounds ? sql`AND ar.ts_event >= ${bounds.from}::timestamptz AND ar.ts_event < ${bounds.to}::timestamptz` : sql``}
     GROUP BY ar.teammate_id, COALESCE(ar.claude_session_id, ar.instance_id::text),
              (ar.ts_event AT TIME ZONE 'UTC')::date, ar.tool, ar.project_id,
              NULLIF(ar.project_basis, ''), NULLIF(ar.activity, '')`
}

function sessionsStatement(
  teammateId: string,
  f: ActivityFilters,
  keys: SessionKeys,
  n: number,
  history: SessionHistoryGate | null,
): SQL {
  const dayExpr = sql`(MAX(s.last_event) AT TIME ZONE 'UTC')::date`
  const tsExpr = sql`to_char(MAX(s.last_event) AT TIME ZONE 'UTC', ${TS_FORMAT})`

  const rows = sessionKeyRowsSql({
    teammateId,
    ids: keys.ids,
    legacyIds: keys.legacyIds,
    ...(f.tool ? { tool: f.tool } : {}),
    history,
  })

  return sql`
    SELECT * FROM (
      SELECT
        'session'::text                       AS kind,
        s.conv                                AS id,
        ${dayExpr}                            AS sort_day,
        ${sql.raw(String(RANK_SESSION))}::int AS sort_rank,
        ${tsExpr}                             AS sort_ts,
        ${dayExpr}::text                      AS day,
        MAX(s.tool)                           AS tool,
        (array_agg(s.project_id::text ORDER BY p.code DESC)
           FILTER (WHERE s.project_id IS NOT NULL))[1]   AS project_id,
        (array_agg(p.code ORDER BY p.code DESC)
           FILTER (WHERE s.project_id IS NOT NULL))[1]   AS project_code,
        (array_agg(p.display_name ORDER BY p.code DESC)
           FILTER (WHERE s.project_id IS NOT NULL))[1]   AS project_display_name,
        MAX(s.activity)                       AS activity,
        SUM(s.tokens)::text                   AS tokens,
        SUM(s.cost_usd)::text                 AS cost_usd,
        bool_or(s.project_id IS NOT NULL)     AS attributed,
        ${tsExpr}                             AS ts_last,
        MIN(s.first_event)::text              AS ts_first,
        MAX(s.instance_id)                    AS instance_id,
        (bool_or(${endedProjectExpr('p')})
         AND bool_or(NOT (${endedProjectExpr('p')}))) AS partly_ended,
        MAX(p.code) FILTER (WHERE ${endedProjectExpr('p')}) AS ended_project_code,
        NULL::boolean                         AS dismissed
      FROM (${rows}) s
      LEFT JOIN project p ON p.id = s.project_id
      GROUP BY s.conv
    ) s
    ORDER BY s.sort_day DESC, s.sort_rank DESC, s.sort_ts DESC, s.id DESC
    LIMIT ${n}
  `
}

export interface SessionOnDayPart {
  project_code: string | null
  project_display_name: string | null
  cost_usd: string
}

export interface SessionOnDayWindow {
  start_min: number
  cost_usd: string
}

export interface SessionOnDay {
  id: string
  windows: SessionOnDayWindow[]
  instance_id: string | null
  first_at: string
  last_at: string
  cost_usd: string
  unpriced?: true
  projects: SessionOnDayPart[]
}

const DAY_SESSION_KEY_LIMIT = 1000
const DAY_CANDIDATE_DAYS = 7

export async function fetchSessionsOnDay(
  tx: Tx,
  teammateId: string,
  day: string,
  cap: number,
): Promise<{ sessions: SessionOnDay[]; truncated: boolean }> {
  const bounds = { from: `${day}T00:00:00.000Z`, to: `${shiftUtcDay(day, 1)}T00:00:00.000Z` }
  const around = {
    from: `${shiftUtcDay(day, -DAY_CANDIDATE_DAYS)}T00:00:00.000Z`,
    to: `${shiftUtcDay(day, DAY_CANDIDATE_DAYS + 1)}T00:00:00.000Z`,
  }
  const key = conversationKeyExpr('ar')
  const onDay = sql`ar.ts_event >= ${bounds.from}::timestamptz AND ar.ts_event < ${bounds.to}::timestamptz`
  // why(invariant): a session the person disowned is out of the day's own amount, so it is out of the day's list too, or the list could hold more than the day.
  // why(perf): candidates come from a bounded window the time index answers, kept by span overlap before the limit; only they read their whole history by session id
  const keys = [
    ...(await tx.execute<{ id: string; legacy: boolean }>(sql`
      SELECT ${key} AS id, bool_or(ar.claude_session_id IS NULL) AS legacy
        FROM attribution_record ar
       WHERE ar.teammate_id = ${teammateId}::uuid
         AND ar.ts_event >= ${around.from}::timestamptz AND ar.ts_event < ${around.to}::timestamptz
         AND ${notQuarantinedSql(teammateId, key)}
       GROUP BY ${key}
      HAVING MIN(ar.ts_event) < ${bounds.to}::timestamptz AND MAX(ar.ts_event) >= ${bounds.from}::timestamptz
       ORDER BY COALESCE(SUM(ar.cost_usd) FILTER (WHERE ${onDay}), 0) DESC, MAX(ar.ts_event) DESC, ${key} DESC
       LIMIT ${DAY_SESSION_KEY_LIMIT}`)),
  ]
  const keyCapHit = keys.length >= DAY_SESSION_KEY_LIMIT
  if (!keys.length) return { sessions: [], truncated: false }
  const ids = keys.map((k) => k.id)
  const legacyIds = keys.filter((k) => k.legacy).map((k) => k.id)
  const spans = await tx.execute<{
    id: string
    instance_id: string | null
    first_at: string
    last_at: string
    cost_usd: string
  } & Record<string, unknown>>(sql`
    SELECT s.conv AS id,
           MAX(s.instance_id) AS instance_id,
           to_char(MIN(s.first_event) AT TIME ZONE 'UTC', ${TS_FORMAT}) AS first_at,
           to_char(MAX(s.last_event) AT TIME ZONE 'UTC', ${TS_FORMAT}) AS last_at,
           COALESCE(SUM(s.cost_usd) FILTER (WHERE s.day = ${day}::date), 0)::text AS cost_usd
      FROM (${keyedLedgerArm(teammateId, ids, legacyIds, undefined, null)}) s
     GROUP BY s.conv
    HAVING MIN(s.first_event) < ${bounds.to}::timestamptz AND MAX(s.last_event) >= ${bounds.from}::timestamptz`)
  const ranked = [...spans].sort((a, b) => Number(b.cost_usd) - Number(a.cost_usd) || (a.id < b.id ? 1 : -1))
  const shown = ranked.slice(0, cap)
  if (!shown.length) return { sessions: [], truncated: keyCapHit }

  const shownIds = shown.map((r) => r.id)
  const shownLegacy = shownIds.filter((id) => legacyIds.includes(id))
  const partRows = await tx.execute<CountsTowardsPartRow>(
    countsTowardsStatement(teammateId, { sessionIds: shownIds, legacySessionIds: shownLegacy, dayIds: [], bounds }),
  )
  const partsOf = new Map<string, Map<string | null, SessionOnDayPart & { usd: number }>>()
  for (const r of partRows) {
    const code = r.project_code
    const held = partsOf.get(r.id) ?? new Map<string | null, SessionOnDayPart & { usd: number }>()
    const cur = held.get(code) ?? { project_code: code, project_display_name: r.project_display_name, cost_usd: '0', usd: 0 }
    cur.usd += Number(r.cost)
    held.set(code, cur)
    partsOf.set(r.id, held)
  }
  // why(perf): one grouped read of the shown sessions over the one day, by the session and time indexes; at most 96 windows each
  const windowRows = await tx.execute<{ id: string; window_idx: number; cost: string; unpriced: boolean } & Record<string, unknown>>(sql`
    SELECT ${conversationKeyExpr('ar')} AS id,
           FLOOR(EXTRACT(EPOCH FROM (ar.ts_event - ${bounds.from}::timestamptz)) / ${sql.raw(String(USAGE_DAY_WINDOW_MINUTES * 60))})::int AS window_idx,
           SUM(ar.cost_usd)::text AS cost,
           COALESCE(BOOL_OR(${codexMissingRate}), FALSE) AS unpriced
      FROM attribution_record ar
     WHERE ar.teammate_id = ${teammateId}::uuid
       AND ${sessionKeyMatch(shownIds, shownLegacy)}
       AND ar.ts_event >= ${bounds.from}::timestamptz AND ar.ts_event < ${bounds.to}::timestamptz
     GROUP BY 1, 2
    HAVING SUM(ar.cost_usd) > 0 OR SUM(ar.tokens) > 0 OR COALESCE(BOOL_OR(${codexMissingRate}), FALSE)
     ORDER BY 1, 2`)
  const windowsOf = new Map<string, SessionOnDayWindow[]>()
  const unpriced = new Set<string>()
  for (const w of windowRows) {
    if (w.unpriced) unpriced.add(w.id)
    const held = windowsOf.get(w.id) ?? []
    held.push({ start_min: Number(w.window_idx) * USAGE_DAY_WINDOW_MINUTES, cost_usd: w.cost })
    windowsOf.set(w.id, held)
  }
  return {
    sessions: shown.map((r) => ({
      id: r.id,
      windows: windowsOf.get(r.id) ?? [],
      instance_id: r.instance_id,
      first_at: r.first_at,
      last_at: r.last_at,
      cost_usd: r.cost_usd,
      ...(unpriced.has(r.id) ? { unpriced: true as const } : {}),
      projects: [...(partsOf.get(r.id)?.values() ?? [])]
        .sort((a, b) => b.usd - a.usd || (a.project_code ?? '').localeCompare(b.project_code ?? '', 'en'))
        .map(({ usd, ...p }) => ({ ...p, cost_usd: String(usd) })),
    })),
    truncated: ranked.length > cap || keyCapHit,
  }
}

export function mergeBranches(sessions: UnionRow[], days: UnionRow[], n: number, m365: UnionRow[] = []): UnionRow[] {
  return [...sessions, ...days, ...m365]
    .sort((a, b) => {
      const da = a.sort_day.slice(0, 10)
      const db = b.sort_day.slice(0, 10)
      if (da !== db) return da < db ? 1 : -1
      return Number(b.sort_rank) - Number(a.sort_rank)
    })
    .slice(0, n)
}

function providerDaysBranch(
  teammateId: string,
  f: ActivityFilters,
  c: ActivityCursor | null,
  n: number,
  resolved: boolean,
): SQL {
  const where: SQL[] = [
    sql`u.teammate_id = ${teammateId}::uuid`,
    sql`(u.cost_usd > 0 OR u.tokens > 0 OR COALESCE(u.credits, 0) > 0)`,
    m365RowVisibleSql(sql`u.tool`),
  ]
  if (f.tool) where.push(sql`u.tool = ${f.tool}`)
  if (f.from) where.push(sql`u.day >= ${f.from}::date`)
  if (f.to) where.push(sql`u.day <= ${f.to}::date`)
  if (resolved && asksPlacement(f)) {
    const teammate = sql`${teammateId}::uuid`
    const ladder = onLadderSql(sql`u.project_id`, sql`u.project_basis`)
    const unplaced = unplacedMoneyShareSql(teammate, sql`u.tool`, sql`u.day`, sql`u.project_basis`)
    if (f.project) {
      where.push(sql`(COALESCE(p.code = ${f.project}, FALSE) OR (${ladder} AND EXISTS (
        SELECT 1 FROM ${ladderSharesSql(teammate, sql`u.tool`, sql`u.day`)} sh
         WHERE sh.live AND sh.code = ${f.project})))`)
    }
    if (f.tagged === 'tagged') where.push(sql`(u.project_id IS NOT NULL OR (${ladder} AND ${unplaced} < 1))`)
    if (f.tagged === 'untagged') where.push(sql`(u.project_id IS NULL AND ${unplaced} > 0)`)
  } else {
    if (f.project) where.push(sql`p.code = ${f.project}`)
    if (f.tagged === 'tagged') where.push(sql`u.project_id IS NOT NULL`)
    if (f.tagged === 'untagged') where.push(sql`u.project_id IS NULL`)
  }
  if (c) where.push(keysetPredicate(sql`u.day`, RANK_PROVIDER_DAY, sql`''::text`, sql`u.id::text`, c))

  return sql`
    SELECT
      'provider-day'::text                        AS kind,
      u.id::text                                  AS id,
      u.day                                       AS sort_day,
      ${sql.raw(String(RANK_PROVIDER_DAY))}::int  AS sort_rank,
      ''::text                                    AS sort_ts,
      u.day::text                                 AS day,
      u.tool                                      AS tool,
      u.project_id::text                          AS project_id,
      p.code                                      AS project_code,
      p.display_name                              AS project_display_name,
      u.activity                                  AS activity,
      CASE WHEN api.tokens_reported IS FALSE THEN NULL ELSE u.tokens::text END AS tokens,
      u.cost_usd::text                            AS cost_usd,
      (u.project_id IS NOT NULL)                  AS attributed,
      NULL::text                                  AS ts_last,
      NULL::text                                  AS ts_first,
      NULL::text                                  AS instance_id,
      NULL::boolean                               AS partly_ended,
      NULL::text                                  AS ended_project_code,
      (u.dismissed_at IS NOT NULL)                AS dismissed,
      CASE WHEN u.tool = 'm365-copilot'
           THEN ${m365UnpricedMonthSql(sql`u.day`, sql`u.credits`)} END AS unpriced_month,
      CASE WHEN u.tool = 'codex' THEN u.credits::text END AS openai_credits,
      u.surface                                   AS surface,
      u.surfaces_used                             AS surfaces_used
    FROM unaccounted_usage u
    LEFT JOIN project p ON p.id = u.project_id
    -- why(provider): Copilot reports no token quantity, but unaccounted_usage.tokens is NOT NULL DEFAULT 0; ask the source rows whether tokens were ever measured
    LEFT JOIN LATERAL (
      SELECT bool_or(d.tokens IS NOT NULL) AS tokens_reported
        FROM v_teammate_usage_daily d
       WHERE d.teammate_id = u.teammate_id AND d.day = u.day AND d.tool = u.tool
    ) api ON TRUE
    WHERE ${sql.join(where, sql` AND `)}
    ORDER BY u.day DESC, u.id::text DESC
    LIMIT ${n}
  `
}

function m365SessionsBranch(
  teammateId: string,
  f: ActivityFilters,
  c: ActivityCursor | null,
  n: number,
  resolved: boolean,
): SQL {
  const s = sql`s`
  const where: SQL[] = [sql`s.teammate_id = ${teammateId}::uuid`, m365SessionUsableSql(s)]
  if (f.tool && f.tool !== M365_TOOL) where.push(sql`FALSE`)
  if (f.from) where.push(sql`s.day >= ${f.from}::date`)
  if (f.to) where.push(sql`s.day <= ${f.to}::date`)
  const tool = sql`${M365_TOOL}::text`
  if (resolved && asksPlacement(f)) {
    const teammate = sql`${teammateId}::uuid`
    const ladder = onLadderSql(sql`s.project_id`, sql`s.project_basis`)
    const unplaced = unplacedMoneyShareSql(teammate, tool, sql`s.day`, sql`s.project_basis`)
    if (f.project) {
      where.push(sql`(COALESCE(p.code = ${f.project}, FALSE) OR (${ladder} AND EXISTS (
        SELECT 1 FROM ${ladderSharesSql(teammate, tool, sql`s.day`)} sh
         WHERE sh.live AND sh.code = ${f.project})))`)
    }
    if (f.tagged === 'tagged') where.push(sql`(s.project_id IS NOT NULL OR (${ladder} AND ${unplaced} < 1))`)
    if (f.tagged === 'untagged') where.push(sql`(s.project_id IS NULL AND ${unplaced} > 0)`)
  } else {
    if (f.project) where.push(sql`p.code = ${f.project}`)
    if (f.tagged === 'tagged') where.push(sql`s.project_id IS NOT NULL`)
    if (f.tagged === 'untagged') where.push(sql`s.project_id IS NULL`)
  }
  const tsFirst = sql`COALESCE(to_char(s.first_at AT TIME ZONE 'UTC', ${TS_FORMAT}), '')`
  if (c) where.push(keysetPredicate(sql`s.day`, RANK_M365_SESSION, tsFirst, sql`s.id::text`, c))

  return sql`
    SELECT
      'm365-session'::text                        AS kind,
      s.id::text                                  AS id,
      s.day                                       AS sort_day,
      ${sql.raw(String(RANK_M365_SESSION))}::int  AS sort_rank,
      ${tsFirst}                                  AS sort_ts,
      s.day::text                                 AS day,
      ${tool}                                     AS tool,
      s.project_id::text                          AS project_id,
      p.code                                      AS project_code,
      p.display_name                              AS project_display_name,
      s.activity                                  AS activity,
      NULL::text                                  AS tokens,
      ${m365SessionCostSql(s)}::text              AS cost_usd,
      (s.project_id IS NOT NULL)                  AS attributed,
      to_char(s.last_at AT TIME ZONE 'UTC', ${TS_FORMAT}) AS ts_last,
      to_char(s.first_at AT TIME ZONE 'UTC', ${TS_FORMAT}) AS ts_first,
      NULL::text                                  AS instance_id,
      NULL::boolean                               AS partly_ended,
      NULL::text                                  AS ended_project_code,
      (s.dismissed_at IS NOT NULL)                AS dismissed,
      s.credits::text                             AS credits,
      ${m365UnpricedMonthSql(sql`s.day`, sql`s.credits`)} AS unpriced_month
    FROM m365_session s
    LEFT JOIN project p ON p.id = s.project_id
    WHERE ${sql.join(where, sql` AND `)}
    ORDER BY s.day DESC, ${tsFirst} DESC, s.id::text DESC
    LIMIT ${n}
  `
}

function toRow(r: UnionRow): ActivityRow {
  const cursor = encodeActivityCursor({
    day: r.sort_day.slice(0, 10),
    rank: Number(r.sort_rank),
    ts: r.sort_ts ?? '',
    id: r.id,
  })
  const base = {
    id: r.id,
    day: r.day,
    tool: r.tool,
    project_id: r.project_id,
    project_code: r.project_code,
    project_display_name: r.project_display_name,
    activity: r.activity,
    tokens: r.tokens === null ? null : Number(r.tokens),
    cost_usd: Number(r.cost_usd).toFixed(2),
    attributed: r.attributed,
    cursor,
  }
  if (r.kind === 'session') {
    return {
      ...base,
      kind: 'session',
      tokens: Number(r.tokens),
      ts_last: r.ts_last!,
      ts_first: r.ts_first ?? r.ts_last!,
      instance_id: r.instance_id,
      device_name: null,
      partly_ended: r.partly_ended ?? false,
      ended_project_code: r.ended_project_code,
    } satisfies ActivitySessionRow
  }
  if (r.kind === 'm365-session') {
    return {
      ...base,
      kind: 'm365-session',
      tokens: null,
      credits: Number(r.credits).toFixed(4),
      ...incompleteOf(r),
      ts_first: r.ts_first,
      ts_last: r.ts_last,
      dismissed: r.dismissed ?? false,
    } satisfies ActivityM365SessionRow
  }
  return {
    ...base,
    kind: 'provider-day',
    dismissed: r.dismissed ?? false,
    ...(r.openai_credits == null ? {} : { openai_credits: r.openai_credits }),
    ...incompleteOf(r),
    ...surfaceOf({ tool: r.tool, surface: r.surface ?? 'interactive', surfaces_used: r.surfaces_used ?? null }),
  } satisfies ActivityProviderDayRow
}

export async function fetchActivityPage(
  tx: Tx,
  teammateId: string,
  f: ActivityFilters,
  opts: {
    limit: number
    cursor?: string | null
    withBreakdowns?: boolean
    withDeviceNames?: boolean
    withBackfilledMark?: boolean
    withCountsTowards?: boolean
    resolvedFilters?: boolean
    m365?: boolean
    today?: string
    sessionHistory?: () => Promise<SessionHistoryGate | null>
    rankDb?: Tx
  },
): Promise<{ rows: ActivityRow[]; hasMore: boolean; nextCursor: string | null }> {
  const cursor = opts.cursor ? decodeActivityCursor(opts.cursor) : null
  if (opts.cursor && !cursor) throw new Error('activity-list: invalid cursor')

  const probe = opts.limit + 1
  const resolved = opts.resolvedFilters ?? opts.withCountsTowards === true
  let sessions: UnionRow[] = []
  let days: UnionRow[] = []
  let legacyIds: string[] = []
  if (f.kind === 'all' || f.kind === 'session') {
    const sessionKeys = await timePhase('act-rank', () =>
      rankSessionKeys(opts.rankDb ?? tx, teammateId, f, cursor, probe, opts.today, resolved),
    )
    legacyIds = sessionKeys.legacyIds
    if (sessionKeys.ids.length) {
      const history = opts.sessionHistory ? await timePhase('act-gate', opts.sessionHistory) : null
      sessions = [
        ...(await timePhase('act-sessions', () =>
          tx.execute<UnionRow>(sessionsStatement(teammateId, f, sessionKeys, probe, history)),
        )),
      ]
    }
  }
  if (f.kind === 'all' || f.kind === 'provider-day') {
    days = [...(await timePhase('act-days', () => tx.execute<UnionRow>(providerDaysBranch(teammateId, f, cursor, probe, resolved))))]
  }

  let m365: UnionRow[] = []
  if (opts.m365 && (f.kind === 'all' || f.kind === 'm365-session')) {
    m365 = [...(await timePhase('act-m365', () => tx.execute<UnionRow>(m365SessionsBranch(teammateId, f, cursor, probe, resolved))))]
  }

  const all = mergeBranches(sessions, days, probe, m365)
  const hasMore = all.length > opts.limit
  const page = all.slice(0, opts.limit).map(toRow)

  const codexIds = page.filter((r) => r.kind === 'session' && r.tool === CODEX_TOOL).map((r) => r.id)
  if (codexIds.length) {
    const legacy = new Set(legacyIds)
    const id = conversationKeyExpr('ar')
    const prices = await tx.execute<{ id: string; estimated: boolean; missing: boolean; native: boolean; source_estimate: boolean }>(sql`
      SELECT ${id} AS id, bool_or(ar.rate_card_id IS NOT NULL) AS estimated,
             bool_or(${codexMissingRate}) AS missing, bool_or(${codexNativeUsd}) AS native,
             bool_or(${codexEstimatedUsd}) AS source_estimate
      FROM attribution_record ar
      WHERE ar.teammate_id = ${teammateId}::uuid AND ar.tool = ${CODEX_TOOL}
        AND ${sessionKeyMatch(codexIds, codexIds.filter((id) => legacy.has(id)))}
      GROUP BY 1`)
    const pricing = new Map([...prices].map((r) => [r.id, codexPricing(r.estimated, r.missing, r.native, r.source_estimate)]))
    for (const r of page) {
      if (r.kind !== 'session' || r.tool !== CODEX_TOOL) continue
      const state = pricing.get(r.id)
      if (state) r.codex_pricing = state
    }
  }

  // why(invariant): the mark is read from the breakdown cells, so asking for it alone would silently mark nothing
  if (opts.withBackfilledMark && !opts.withBreakdowns) throw new Error('withBackfilledMark needs withBreakdowns')
  if (opts.withBreakdowns) {
    const convIds = page.filter((r) => r.kind === 'session').map((r) => r.id)
    if (convIds.length) {
      const legacy = new Set(legacyIds)
      const cells = groupCells(
        await timePhase('act-breakdowns', () =>
          fetchBreakdownCells(tx, teammateId, convIds, convIds.filter((id) => legacy.has(id))),
        ),
      )
      for (const r of page) {
        if (r.kind !== 'session') continue
        const own = cells.get(r.id) ?? []
        Object.assign(r, breakdownFields(own))
        if (opts.withBackfilledMark && own.some((c) => c.backfilled)) r.backfilled = true
      }
    }
  }

  // why(security): device names are read for the page only; the CSV never asks, so a name cannot reach a file
  if (opts.withDeviceNames) {
    const names = await timePhase('act-names', () =>
      ownDeviceNames(
        tx,
        teammateId,
        page.map((r) => (r.kind === 'session' ? r.instance_id : null)),
      ),
    )
    for (const r of page) {
      if (r.kind === 'session' && r.instance_id) r.device_name = names.get(r.instance_id) ?? null
    }
  }

  if (opts.withCountsTowards && page.length) {
    const sessionIds = page.filter((r) => r.kind === 'session').map((r) => r.id)
    const legacy = new Set(legacyIds)
    const placed = await timePhase('act-counts-towards', () =>
      fetchCountsTowards(tx, teammateId, {
        sessionIds,
        legacySessionIds: sessionIds.filter((id) => legacy.has(id)),
        dayIds: page.filter((r) => r.kind === 'provider-day').map((r) => r.id),
        ...(page.some((r) => r.kind === 'm365-session')
          ? { m365SessionIds: page.filter((r) => r.kind === 'm365-session').map((r) => r.id) }
          : {}),
        ...(f.tool ? { tool: f.tool } : {}),
      }),
    )
    for (const r of page) {
      const ct = placed.get(countsTowardsKey(r.kind, r.id))
      if (ct) r.counts_towards = ct
    }
  }

  return {
    rows: page,
    hasMore,
    nextCursor: hasMore && page.length ? (page[page.length - 1]!.cursor ?? null) : null,
  }
}

export async function fetchActivityForExport(
  tx: Tx,
  teammateId: string,
  f: ActivityFilters,
  limit: number,
  today?: string,
  resolvedFilters = false,
  m365 = false,
): Promise<ActivityRow[]> {
  const out: ActivityRow[] = []
  let cursor: string | null = null
  // why(perf): page size is capped so one export cannot become one enormous query
  const step = 500
  while (out.length < limit) {
    const page: Awaited<ReturnType<typeof fetchActivityPage>> = await fetchActivityPage(tx, teammateId, f, {
      limit: Math.min(step, limit - out.length),
      cursor,
      today,
      resolvedFilters,
      m365,
    })
    out.push(...page.rows)
    if (!page.hasMore || !page.nextCursor) break
    cursor = page.nextCursor
  }
  return out
}
