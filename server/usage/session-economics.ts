import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sessionRowsSql } from './session-rows'
import { sessionCostText } from './breakdowns'
import { sessionPriceMayBeMissingSql, sessionPriceMayBePartial } from '../../shared/usage/provider-capabilities'
import { CACHE_WRITE_DOMINATES_SHARE, ECON_MIN_SESSIONS, typicalPosition } from '../../shared/usage/session-economics'
import type { SessionTypical } from '../../shared/schemas/usage'
import { cleanDisplayText, PROJECT_NAME_MAX } from '../../shared/schemas/display-text'
import type { RollupGate } from './rollup-gate'
import type { SpendWindow } from './complete-spend'
import { spendByTool } from './spend'
import type { ServerClock } from '../../shared/reports/clock'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface SessionEconomics {
  sessions: number
  medianUsd: number | null
  p90Usd: number | null
  topShare: { n: number; pct: number | null }
  arm: 'otel'
}

const TOP_SHARE_N = 3

// why(invariant): the resolved usage total leaves out sessions a developer disowned (open 'api-uncorroborated' quarantine), so every statistic over the same session rows leaves them out too, or the median and the costliest session count dollars the total does not.
export function notQuarantinedSql(teammateId: string, conv = sql`sr.conv`) {
  return sql`NOT EXISTS (
    SELECT 1 FROM session_quarantine sq
     WHERE sq.teammate_id = ${teammateId}::uuid AND sq.conversation_id = ${conv}
       AND sq.resolved_at IS NULL AND sq.reason = 'api-uncorroborated')`
}

export interface ToolSessions {
  sessions: number
  medianUsd: number | null
  activeDays: number
  days: Array<{ day: string; sessions: number; projects: string[] }>
}

const keptSql = (teammateId: string, window: SpendWindow, gate: RollupGate | null, tools?: readonly string[]) => sql`
      SELECT sr.conv, sr.day, sr.tool, sr.project_id, sr.cost_usd
        FROM (${sessionRowsSql({ teammateId, window, gate })}) sr
       WHERE ${notQuarantinedSql(teammateId)}${tools === undefined ? sql`` : sql` AND sr.tool = ANY(${sql.param(tools)}::text[])`}`

const convSql = sql`
      SELECT k.conv, SUM(k.cost_usd) AS cost_usd,
             SUM(k.cost_usd) = 0 AND bool_or(k.tool IN (${sessionPriceMayBeMissingSql()})) AS unpriced
        FROM kept k
       GROUP BY k.conv`

// why(invariant): what a typical session costs is said only when every session has a price; one without would count as $0 and pull the figure down.
const typicalSql = (share: number) => sql`CASE WHEN bool_or(unpriced) THEN NULL
           ELSE percentile_cont(${sql.raw(String(share))}) WITHIN GROUP (ORDER BY cost_usd)::numeric(14, 6) END::text`

interface EconRow extends Record<string, unknown> {
  sessions: string
  median_usd: string | null
  p90_usd: string | null
  total_usd: string | null
  top_usd: string | null
}

export async function sessionEconomics(
  tx: Tx,
  teammateId: string,
  window: SpendWindow,
  gate: RollupGate | null = null,
  tool?: string,
): Promise<SessionEconomics> {
  const rows = await tx.execute<EconRow>(sql`
    WITH kept AS MATERIALIZED (
${keptSql(teammateId, window, gate, tool === undefined ? undefined : [tool])}
    ),
    conv AS (${convSql})
    SELECT
      COUNT(*)::text                                                        AS sessions,
      ${typicalSql(0.5)} AS median_usd,
      ${typicalSql(0.9)} AS p90_usd,
      SUM(cost_usd)::text                                                   AS total_usd,
      (SELECT SUM(top.cost_usd)
         FROM (SELECT c2.cost_usd FROM conv c2
               ORDER BY c2.cost_usd DESC LIMIT ${TOP_SHARE_N}) top)::text   AS top_usd
      FROM conv
  `)
  const row = [...rows][0]
  const sessions = row ? Number(row.sessions) : 0
  if (!row || sessions === 0) {
    return { sessions: 0, medianUsd: null, p90Usd: null, topShare: { n: TOP_SHARE_N, pct: null }, arm: 'otel' }
  }
  const total = row.total_usd === null ? 0 : Number(row.total_usd)
  const top = row.top_usd === null ? 0 : Number(row.top_usd)
  return {
    sessions,
    medianUsd: row.median_usd === null ? null : Number(row.median_usd),
    p90Usd: row.p90_usd === null ? null : Number(row.p90_usd),
    topShare: {
      n: TOP_SHARE_N,
      pct: total > 0 ? Number(((top / total) * 100).toFixed(1)) : null,
    },
    arm: 'otel',
  }
}

interface ToolSessionsRow extends Record<string, unknown> {
  sessions: number
  median_usd: string | null
  days: Array<{ day: string; sessions: number; projects: string[] | null }> | null
}

// why(invariant): one tool's sessions come from the same rows and quarantine rule as the all-tool figure, so the opened row and the session page count alike.
export async function toolSessions(
  tx: Tx,
  teammateId: string,
  tools: readonly string[],
  window: SpendWindow,
  gate: RollupGate | null = null,
): Promise<ToolSessions> {
  if (tools.length === 0) return { sessions: 0, medianUsd: null, activeDays: 0, days: [] }
  const rows = await tx.execute<ToolSessionsRow>(sql`
    WITH kept AS MATERIALIZED (${keptSql(teammateId, window, gate, tools)}
    ),
    conv AS (${convSql}),
    per_day AS (
      SELECT k.day::text AS day, COUNT(DISTINCT k.conv)::int AS sessions,
             array_agg(DISTINCT p.display_name ORDER BY p.display_name) FILTER (WHERE p.id IS NOT NULL) AS projects
        FROM kept k
        LEFT JOIN project p ON p.id = k.project_id
       GROUP BY k.day
    )
    SELECT (SELECT COUNT(*) FROM conv)::int AS sessions,
           (SELECT ${typicalSql(0.5)} FROM conv) AS median_usd,
           (SELECT json_agg(json_build_object('day', d.day, 'sessions', d.sessions, 'projects', d.projects)) FROM per_day d) AS days
  `)
  const row = [...rows][0]
  const days = (row?.days ?? []).map((d) => ({
    day: d.day,
    sessions: Number(d.sessions),
    projects: (d.projects ?? []).map((name) => cleanDisplayText(name, PROJECT_NAME_MAX)),
  }))
  return {
    sessions: Number(row?.sessions ?? 0),
    medianUsd: row?.median_usd == null ? null : Number(row.median_usd),
    activeDays: days.length,
    days,
  }
}

// why(invariant): the comparison is the person's own sessions of the session's own tool and UTC month, from the same rows the Usage page counts, so the two never disagree; a Copilot session is compared on cost only because its lanes are not priced per token type.
export async function sessionTypical(
  tx: Tx,
  teammateId: string,
  a: {
    month: string
    clock: ServerClock
    window: SpendWindow
    gate: RollupGate | null
    costUsd: number
    spansMonths: boolean
    // why(invariant): the cache-write lane is the session's whole life, so its share is taken of the whole cost, while the position uses the cost inside the month.
    lifetimeCostUsd?: number
    tool: string
    cacheWriteUsd: number | null
  },
): Promise<SessionTypical | null> {
  const econ = await sessionEconomics(tx, teammateId, a.window, a.gate, a.tool)
  if (econ.sessions >= ECON_MIN_SESSIONS && econ.medianUsd === null) return null
  // why(invariant): a session can mix requests with a price and without, so its sum above $0 does not say it is whole; the tool's own amount says whether any is missing.
  if (econ.sessions >= ECON_MIN_SESSIONS && sessionPriceMayBePartial(a.tool)) {
    const spend = await spendByTool(tx, { scope: { teammateId, gate: a.gate }, window: a.window, clock: a.clock, archivedThrough: Promise.resolve(null) })
    if (spend.rows.some((r) => r.unpriced && r.names.includes(a.tool))) return null
  }
  const enough = econ.sessions >= ECON_MIN_SESSIONS && econ.medianUsd !== null && econ.p90Usd !== null
  const wholeCost = a.lifetimeCostUsd ?? a.costUsd
  const dominates =
    a.tool === 'claude-code' && a.cacheWriteUsd !== null && wholeCost > 0 && a.cacheWriteUsd / wholeCost >= CACHE_WRITE_DOMINATES_SHARE
  return {
    month: a.month,
    month_cost_usd: a.costUsd.toFixed(2),
    spans_months: a.spansMonths,
    sessions: econ.sessions,
    enough,
    median_usd: enough ? sessionCostText(econ.medianUsd!) : null,
    p90_usd: enough ? sessionCostText(econ.p90Usd!) : null,
    position: enough ? typicalPosition(a.costUsd, econ.medianUsd!, econ.p90Usd!) : null,
    cache_write_dominates: dominates,
  }
}
