import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import {
  resolveRollupCoverage,
  resolveRollupGatesAndOlder,
  splitBounds,
  type RollupCoverage,
  type RollupGate,
} from './rollup-gate'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface SessionRowsOptions {
  teammateId: string
  window: { startIso: string; endIso: string }
  gate: RollupGate | null
  untaggedOnly?: boolean
}

export const SESSION_ROW_COLUMNS = [
  'teammate_id',
  'conv',
  'day',
  'tool',
  'project_id',
  'project_basis',
  'activity',
  'cost_usd',
  'tokens',
  'record_count',
  'first_event',
  'last_event',
  'instance_id',
] as const

export const ABOVE_ARCHIVE = sql`s.day >= COALESCE(
      (SELECT (las.archived_through AT TIME ZONE 'UTC')::date
         FROM ledger_archive_state las WHERE las.id = 'singleton'),
      '-infinity'::date)`

function ledgerArm(teammateId: string, fromIso: string, toIso: string | SQL, untaggedOnly: boolean): SQL {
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
     -- why(perf): the person goes in as a subquery so the planner cannot weigh them by name; a heavy person who is most of a young month's partition otherwise tips this read into a sequential scan of it
     WHERE ar.teammate_id = (SELECT ${teammateId}::uuid)
       AND ar.ts_event >= ${fromIso}::timestamptz
       AND ar.ts_event <  ${toIso}::timestamptz
       ${untaggedOnly ? sql`AND ar.project_id IS NULL` : sql``}
     GROUP BY ar.teammate_id, COALESCE(ar.claude_session_id, ar.instance_id::text),
              (ar.ts_event AT TIME ZONE 'UTC')::date, ar.tool, ar.project_id,
              NULLIF(ar.project_basis, ''), NULLIF(ar.activity, '')`
}

// why(rls): a reader that takes this must still name the teammate in its own SQL: RLS does not apply to the app connection
export function sessionRowsSql(opts: SessionRowsOptions): SQL {
  const { teammateId, window, gate } = opts
  const untaggedOnly = opts.untaggedOnly === true
  const b = gate ? splitBounds(gate, window) : null
  if (!b) return ledgerArm(teammateId, window.startIso, window.endIso, untaggedOnly)
  const live = Date.parse(b.liveFrom) < Date.parse(window.endIso) ? sql`
    UNION ALL
    ${ledgerArm(teammateId, b.liveFrom, window.endIso, untaggedOnly)}` : sql``
  if (b.rollupTo === null) return ledgerArm(teammateId, b.liveFrom, window.endIso, untaggedOnly)
  return sql`
    SELECT s.teammate_id, s.session_key AS conv, s.day, s.tool, s.project_id,
           s.project_basis, s.activity, s.cost_usd, s.tokens, s.record_count,
           s.first_event, s.last_event, s.instance_id
      FROM usage_session_daily s
     WHERE s.teammate_id = ${teammateId}::uuid
       AND s.day >= ${b.rollupFrom}::date
       AND s.day <= ${b.rollupTo}::date
       AND ${ABOVE_ARCHIVE}
       ${untaggedOnly ? sql`AND s.project_id IS NULL` : sql``}${live}`
}

interface HistoryRowsOptions {
  teammateId: string
  window: { startIso: string; endIso: string }
  gate: RollupGate | null
  olderTrusted: boolean
}

function historyRowsSql(opts: HistoryRowsOptions, untaggedOnly: boolean): SQL {
  const { teammateId, window, gate } = opts
  const b = gate ? splitBounds(gate, window) : null
  if (!b || !opts.olderTrusted) {
    return ledgerArm(teammateId, '-infinity', window.endIso, untaggedOnly)
  }
  return sql`
    SELECT s.teammate_id, s.session_key AS conv, s.day, s.tool, s.project_id,
           s.project_basis, s.activity, s.cost_usd, s.tokens, s.record_count,
           s.first_event, s.last_event, s.instance_id
      FROM usage_session_daily s
     WHERE s.teammate_id = ${teammateId}::uuid
       ${untaggedOnly ? sql`AND s.project_id IS NULL` : sql``}
       AND s.day < ${b.rollupFrom}::date
       AND ${ABOVE_ARCHIVE}
    UNION ALL
    ${sessionRowsSql({ teammateId, window, gate, untaggedOnly })}`
}

export const untaggedHistoryRowsSql = (opts: HistoryRowsOptions): SQL => historyRowsSql(opts, true)

// why(invariant): a record that arrived after its day was archived stays in the ledger and is on no daily row the readers take, so it is read beside them.
const ARCHIVED_THROUGH = sql`(SELECT las.archived_through FROM ledger_archive_state las WHERE las.id = 'singleton')`

// why(perf): whether a session was ever answered is read off its daily rows in one pass; asked of the ledger it reads every record the person has.
export function unansweredHistoryRowsSql(teammateId: string, history: SessionHistoryGate | null, nowIso: string): SQL {
  const daily = history?.gate != null && history.olderTrusted && splitBounds(history.gate, history.window) !== null
  const rows = historyRowsSql({
    teammateId,
    window: history?.window ?? { startIso: nowIso, endIso: nowIso },
    gate: history?.gate ?? null,
    olderTrusted: history?.olderTrusted ?? false,
  }, false)
  return sql`
    SELECT a.* FROM (
      SELECT h.*, BOOL_OR(h.project_id IS NOT NULL OR h.project_basis = 'person-none') OVER (PARTITION BY h.conv) AS answered
        FROM (${rows}${daily ? sql` UNION ALL ${ledgerArm(teammateId, '-infinity', ARCHIVED_THROUGH, false)}` : sql``}) h) a
     WHERE NOT COALESCE(a.answered, FALSE)`
}

export interface SessionHistoryGate {
  window: { startIso: string; endIso: string }
  gate: RollupGate | null
  olderTrusted: boolean
}

export async function resolveSessionHistoryGate(
  tx: Tx,
  nowIso: string,
  teammateId: string,
  name: string,
): Promise<SessionHistoryGate | null> {
  return sessionHistoryGateFor(tx, await resolveRollupCoverage(tx, nowIso, teammateId), nowIso, teammateId, name)
}

export async function sessionHistoryGateFor(
  tx: Tx,
  coverage: RollupCoverage | null,
  nowIso: string,
  teammateId: string,
  name: string,
): Promise<SessionHistoryGate | null> {
  if (!coverage) return null
  const horizonStart = new Date(
    Date.parse(`${coverage.todayUtc}T00:00:00.000Z`) - coverage.horizonDays * 86_400_000,
  ).toISOString()
  const window = { startIso: horizonStart, endIso: nowIso }
  const {
    gates: [gate],
    olderCurrent,
  } = await resolveRollupGatesAndOlder(tx, coverage, [window], nowIso, teammateId, [name], horizonStart.slice(0, 10))
  const olderTrusted = olderCurrent && !coverage.pendingRebuilds.some((r) => r.first < horizonStart.slice(0, 10))
  return { window, gate: gate ?? null, olderTrusted }
}
