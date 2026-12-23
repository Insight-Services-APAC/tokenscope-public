// why(perf): single-subject ledger read served by the (teammate_id, ts_event) index, not a fan-out
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { conversationKeyExpr } from '../db/conversation-key'
import {
  cacheStats,
  fidelitySplit,
  pivotByModel,
  pivotByTokenType,
  type BreakdownCell,
} from './breakdowns'
import { notQuarantinedSql } from './session-economics'
import type { ActivityDetail, ActivitySession } from '../../shared/schemas/usage'

type Tx = PostgresJsDatabase<Record<string, unknown>>

interface CellRow extends Record<string, unknown> {
  model: string
  token_type: string
  tokens: string
  cost_usd: string
  tier2_cost_usd: string
}
interface SessRow extends Record<string, unknown> {
  session_id: string
  project_code: string | null
  project_display_name: string | null
  tokens: string
  cost_usd: string
  ts_last: string
  session_count: string
}

const SESSION_LIMIT = 100

export async function fetchActivityDetail(
  tx: Tx,
  teammateId: string,
  activity: string,
  windowDays: number,
): Promise<ActivityDetail> {
  const cellRows = await tx.execute<CellRow>(sql`
    SELECT ar.model,
           ar.token_type,
           SUM(ar.tokens)::text AS tokens,
           SUM(ar.cost_usd)::text AS cost_usd,
           COALESCE(SUM(ar.cost_usd) FILTER (WHERE ar.fidelity_tier = 'tier-2'), 0)::text AS tier2_cost_usd
    FROM attribution_record ar
    WHERE ar.teammate_id = ${teammateId}::uuid
      AND ar.activity = ${activity}
      AND ar.ts_event >= (now() - make_interval(days => ${windowDays}))
      AND ${notQuarantinedSql(teammateId, conversationKeyExpr('ar'))}
    GROUP BY ar.model, ar.token_type
  `)
  const cells: BreakdownCell[] = [...cellRows].map((r) => ({
    conversation_id: '',
    model: r.model,
    token_type: r.token_type,
    tokens: Number(r.tokens),
    cost_usd: Number(r.cost_usd),
    tier2_cost_usd: Number(r.tier2_cost_usd),
    lane_priced: null,
  }))
  const totalCost = cells.reduce((a, c) => a + c.cost_usd, 0)
  const totalTokens = cells.reduce((a, c) => a + c.tokens, 0)

  const sessRows = await tx.execute<SessRow>(sql`
    SELECT ${conversationKeyExpr('ar')} AS session_id,
           MAX(p.code) AS project_code,
           MAX(p.display_name) AS project_display_name,
           SUM(ar.tokens)::text AS tokens,
           SUM(ar.cost_usd)::text AS cost_usd,
           MAX(ar.ts_event)::text AS ts_last,
           COUNT(*) OVER ()::text AS session_count
    FROM attribution_record ar
    LEFT JOIN project p ON p.id = ar.project_id
    WHERE ar.teammate_id = ${teammateId}::uuid
      AND ar.activity = ${activity}
      AND ar.ts_event >= (now() - make_interval(days => ${windowDays}))
      AND ${notQuarantinedSql(teammateId, conversationKeyExpr('ar'))}
    GROUP BY ${conversationKeyExpr('ar')}
    ORDER BY SUM(ar.cost_usd) DESC
    LIMIT ${SESSION_LIMIT}
  `)
  const sessions: ActivitySession[] = [...sessRows].map((r) => ({
    session_id: r.session_id,
    project_code: r.project_code,
    project_display_name: r.project_display_name,
    cost_usd: Number(r.cost_usd).toFixed(2),
    tokens: Number(r.tokens),
    ts_last: r.ts_last,
  }))

  return {
    activity,
    window_days: windowDays,
    total_cost_usd: totalCost.toFixed(2),
    total_tokens: totalTokens,
    // why(invariant): every session behind the total, not only the costliest that are listed.
    session_count: Number([...sessRows][0]?.session_count ?? 0),
    by_model: pivotByModel(cells),
    by_token_type: pivotByTokenType(cells),
    cache: cacheStats(cells),
    fidelity: fidelitySplit(cells),
    sessions,
  }
}
