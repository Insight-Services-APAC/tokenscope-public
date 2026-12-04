import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sessionRowsSql } from './session-rows'
import { CACHE_WRITE_DOMINATES_SHARE, ECON_MIN_SESSIONS, typicalPosition } from '../../shared/usage/session-economics'
import type { SessionTypical } from '../../shared/schemas/usage'
import type { RollupGate } from './rollup-gate'
import type { SpendWindow } from './complete-spend'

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
): Promise<SessionEconomics> {
  const rows = await tx.execute<EconRow>(sql`
    WITH conv AS (
      SELECT sr.conv AS conversation_id,
             SUM(sr.cost_usd) AS cost_usd
        FROM (${sessionRowsSql({ teammateId, window, gate })}) sr
       WHERE ${notQuarantinedSql(teammateId)}
       GROUP BY sr.conv
    )
    SELECT
      COUNT(*)::text                                                        AS sessions,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY cost_usd)::numeric(14, 6)::text AS median_usd,
      percentile_cont(0.9) WITHIN GROUP (ORDER BY cost_usd)::numeric(14, 6)::text AS p90_usd,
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

// why(invariant): the comparison is the person's own sessions of the session's own UTC month, from the same rows the Usage page counts, so the two never disagree; a Copilot session is compared on cost only because its lanes are not priced per token type.
export async function sessionTypical(
  tx: Tx,
  teammateId: string,
  a: {
    month: string
    window: SpendWindow
    gate: RollupGate | null
    costUsd: number
    spansMonths: boolean
    // why(invariant): the cache-write lane is the session's whole life, so its share is taken of the whole cost, while the position uses the cost inside the month.
    lifetimeCostUsd?: number
    tool: string
    cacheWriteUsd: number | null
  },
): Promise<SessionTypical> {
  const econ = await sessionEconomics(tx, teammateId, a.window, a.gate)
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
    median_usd: enough ? econ.medianUsd!.toFixed(2) : null,
    p90_usd: enough ? econ.p90Usd!.toFixed(2) : null,
    position: enough ? typicalPosition(a.costUsd, econ.medianUsd!, econ.p90Usd!) : null,
    cache_write_dominates: dominates,
  }
}
