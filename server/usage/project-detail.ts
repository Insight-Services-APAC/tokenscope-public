import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { conversationKeyExpr } from '../db/conversation-key'
import { frozenRemainderSql, unplacedMoneyShareSql } from './ladder'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface UntaggedPressure {
  conversations: number
  cost_usd: string
  tokens: number
}

export async function fetchUntaggedPressure(
  tx: Tx,
  projectId: string,
  window: { startIso: string; endIso: string },
): Promise<UntaggedPressure> {
  // why(perf): EXISTS, not JOIN, so overlapping assignment windows do not multiply rows; sum per group before the ladder lookups, which run once per group
  const rows = await tx.execute<{ convs: string; cost_usd: string; tokens: string }>(sql`
    WITH grp AS MATERIALIZED (
      SELECT ar.teammate_id, ${conversationKeyExpr('ar')} AS conv,
             (ar.ts_event AT TIME ZONE 'UTC')::date AS day, ar.tool, ar.project_basis,
             SUM(ar.cost_usd) AS cost_usd, SUM(ar.tokens) AS tokens
        FROM attribution_record ar
       WHERE ar.project_id IS NULL
         AND ar.project_basis IS DISTINCT FROM 'person-none'
         AND ar.ts_event >= ${window.startIso}::timestamptz
         AND ar.ts_event <  ${window.endIso}::timestamptz
         -- why(perf): members first: the ledger is read by person through its teammate indexes, not every unallocated row of the window
         AND ar.teammate_id = ANY(ARRAY(
           SELECT DISTINCT pa.teammate_id FROM project_assignment pa
            WHERE pa.project_id = ${projectId}::uuid
              AND pa.effective && tstzrange(
                LEAST(${window.startIso}::timestamptz, ${window.endIso}::timestamptz),
                ${window.endIso}::timestamptz
              )
         ))
         AND EXISTS (
           SELECT 1 FROM project_assignment pa
           WHERE pa.teammate_id = ar.teammate_id
             AND pa.project_id = ${projectId}::uuid
             AND pa.effective @> ar.ts_event
         )
         AND NOT EXISTS (
           SELECT 1 FROM session_assignment sa
           WHERE sa.teammate_id = ar.teammate_id
             AND sa.claude_session_id = ${conversationKeyExpr('ar')}
             AND sa.dismissed_at IS NOT NULL
         )
       GROUP BY 1, 2, 3, 4, 5
    ),
    -- why(perf): unnest the conversations after the share is known: a join back to grp on these keys is a nested loop over two CTEs
    keyed AS MATERIALIZED (
      SELECT g.teammate_id, g.tool, g.day, g.project_basis,
             array_agg(g.conv) AS convs, array_agg(g.cost_usd) AS costs, array_agg(g.tokens) AS toks
        FROM grp g
       GROUP BY 1, 2, 3, 4
    ),
    k AS MATERIALIZED (
      SELECT d.convs, d.costs, d.toks, un.share
        FROM keyed d
        CROSS JOIN LATERAL (
          SELECT ${unplacedMoneyShareSql(sql`d.teammate_id`, sql`d.tool`, sql`d.day`, sql`d.project_basis`)} AS share
        ) un
       WHERE un.share > 0
         AND NOT ${frozenRemainderSql(sql`d.teammate_id`, sql`d.tool`, sql`d.day`, sql`un.share`)}
    )
    SELECT COUNT(DISTINCT c.conv)::text AS convs,
           COALESCE(SUM(c.cost_usd * k.share), 0)::text AS cost_usd,
           COALESCE(SUM(floor(c.tokens * k.share)), 0)::bigint::text AS tokens
    FROM k
    CROSS JOIN LATERAL unnest(k.convs, k.costs, k.toks) AS c(conv, cost_usd, tokens)
  `)
  const r = [...rows][0]
  return {
    conversations: Number(r?.convs ?? 0),
    cost_usd: Number(r?.cost_usd ?? 0).toFixed(2),
    tokens: Number(r?.tokens ?? 0),
  }
}
