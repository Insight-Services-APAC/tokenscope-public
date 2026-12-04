import { sql, type SQL } from 'drizzle-orm'

export interface CorroboratedOtelOptions {
  startExpr: SQL
  endExpr: SQL
  extra?: SQL
  withTool: boolean
  withTokens: boolean
  withModel?: boolean
}

function completenessGated(measure: SQL, gate: SQL): SQL {
  return sql`CASE WHEN ${gate}
                  THEN SUM(${measure})
                  ELSE COALESCE(SUM(${measure}) FILTER (WHERE ar.billing_lane <> 'self-billed'), 0)
             END`
}

const UNKNOWN_ROW = sql`ar.billing_lane IS NULL OR ar.billing_lane = 'unknown'`

export function corroboratedOtelDaily(opts: CorroboratedOtelOptions): SQL {
  const day = sql`(ar.ts_event AT TIME ZONE 'UTC')::date`
  const toolSelect = opts.withTool ? sql`, ar.tool` : sql``
  const toolGroup = opts.withTool ? sql`, ar.tool` : sql``
  const modelSelect = opts.withModel ? sql`, btrim(ar.model) AS model` : sql``
  const modelGroup = opts.withModel ? sql`, btrim(ar.model)` : sql``
  const gate = opts.withModel
    ? sql`bool_or(bool_or(${UNKNOWN_ROW})) OVER (PARTITION BY ar.teammate_id, ${day}${toolGroup})`
    : sql`bool_or(${UNKNOWN_ROW})`
  // why(provider): the provider's day counts uncached input and output tokens only, so telemetry's cache reads and writes are left out here; subtracting them made a day with gaps in telemetry lose its missing tokens.
  const tokens = opts.withTokens
    ? sql`, ${completenessGated(sql`CASE WHEN ar.token_type IN ('cache-read', 'cache-write') THEN 0 ELSE ar.tokens END`, gate)} AS otel_tokens`
    : sql``
  return sql`
    SELECT ar.teammate_id,
           ${day} AS day${toolSelect}${modelSelect},
           ${completenessGated(sql`ar.cost_usd`, gate)} AS otel_usd${tokens}
    FROM attribution_record ar
    WHERE ar.ts_event >= ${opts.startExpr}
      AND ar.ts_event < ${opts.endExpr}
      ${opts.extra ?? sql``}
      AND NOT EXISTS (
        SELECT 1 FROM session_quarantine sq
        WHERE sq.teammate_id = ar.teammate_id
          AND sq.conversation_id = COALESCE(ar.claude_session_id, ar.instance_id::text)
          AND sq.resolved_at IS NULL
          AND sq.reason = 'api-uncorroborated'
      )
    GROUP BY ar.teammate_id, ${day}${toolGroup}${modelGroup}
  `
}

// why(invariant): lower case only, the exact strings instance_id::text yields, so the instance arm matches what the conversation key's text comparison matches.
const UUID_TEXT = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

export function disownedLedgerCellsSql(teammateId: string, window: { startIso: string; endIso: string }): SQL {
  // why(perf): the read starts from the person's few open quarantines and reaches the ledger through its session and instance indexes, so a heavy month is never scanned for them; the conversation key is split into its two arms because the COALESCE form cannot use either index.
  // why(invariant): the conversations are distinct before the join, because a conversation can hold an open quarantine row per instance and must be subtracted once.
  return sql`
    WITH q AS (
      SELECT DISTINCT sq.conversation_id
        FROM session_quarantine sq
       WHERE sq.teammate_id = ${teammateId}::uuid
         AND sq.resolved_at IS NULL
         AND sq.reason = 'api-uncorroborated'
    ), rows AS (
      SELECT ar.ts_event, ar.model, ar.token_type, ar.query_source, ar.tokens, ar.cost_usd
        FROM q JOIN attribution_record ar ON ar.claude_session_id = q.conversation_id
       WHERE ar.teammate_id = ${teammateId}::uuid
         AND ar.ts_event >= ${window.startIso}::timestamptz
         AND ar.ts_event <  ${window.endIso}::timestamptz
      UNION ALL
      SELECT ar.ts_event, ar.model, ar.token_type, ar.query_source, ar.tokens, ar.cost_usd
        FROM q JOIN attribution_record ar
          ON ar.instance_id = CASE WHEN q.conversation_id ~ ${UUID_TEXT} THEN q.conversation_id::uuid END
       WHERE ar.claude_session_id IS NULL
         AND ar.teammate_id = ${teammateId}::uuid
         AND ar.ts_event >= ${window.startIso}::timestamptz
         AND ar.ts_event <  ${window.endIso}::timestamptz
    )
    SELECT (ts_event AT TIME ZONE 'UTC')::date::text AS day,
           model, token_type, query_source,
           SUM(tokens) AS tokens,
           SUM(cost_usd) AS cost_usd
      FROM rows
     GROUP BY 1, model, token_type, query_source`
}
