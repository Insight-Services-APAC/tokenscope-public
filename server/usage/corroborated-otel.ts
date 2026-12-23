import { sql, type SQL } from 'drizzle-orm'
import { CODEX_THREAD_QUERY_SOURCE } from '../../shared/usage/openai-surface'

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

const OPEN_DISOWNED_QUARANTINE = sql`sq.resolved_at IS NULL
         AND sq.reason = 'api-uncorroborated'`

// why(invariant): the many-person form of disownedLedgerCellsSql below, keyed by person: the same open quarantines, the same two conversation arms and the same distinct conversations, so a person's verdict is the one their own read gives.
export function disownedLedgerCellsForPeopleSql(
  people: SQL,
  window: { startIso: string; endIso: string },
): SQL {
  return sql`
    WITH q AS (
      SELECT DISTINCT sq.teammate_id, sq.conversation_id
        FROM session_quarantine sq
       WHERE sq.teammate_id IN (${people})
         AND ${OPEN_DISOWNED_QUARANTINE}
    ), rows AS (
      SELECT q.teammate_id, ar.ts_event, ar.tool, ar.model, ar.token_type, ar.query_source, ar.tokens, ar.cost_usd
        FROM q JOIN attribution_record ar ON ar.claude_session_id = q.conversation_id
       WHERE ar.teammate_id = q.teammate_id
         AND ar.ts_event >= ${window.startIso}::timestamptz
         AND ar.ts_event <  ${window.endIso}::timestamptz
      UNION ALL
      SELECT q.teammate_id, ar.ts_event, ar.tool, ar.model, ar.token_type, ar.query_source, ar.tokens, ar.cost_usd
        FROM q JOIN attribution_record ar
          ON ar.instance_id = CASE WHEN q.conversation_id ~ ${UUID_TEXT} THEN q.conversation_id::uuid END
       WHERE ar.claude_session_id IS NULL
         AND ar.teammate_id = q.teammate_id
         AND ar.ts_event >= ${window.startIso}::timestamptz
         AND ar.ts_event <  ${window.endIso}::timestamptz
    )
    SELECT teammate_id, (ts_event AT TIME ZONE 'UTC')::date::text AS day,
           tool, model, token_type, query_source,
           SUM(tokens) AS tokens,
           SUM(cost_usd) AS cost_usd
      FROM rows
     GROUP BY teammate_id, 2, tool, model, token_type, query_source`
}

export function disownedLedgerCellsSql(
  teammateId: string,
  window: { startIso: string; endIso: string },
  tier?: 'tier-2',
): SQL {
  const ofTier = tier === undefined ? sql`` : sql` AND ar.fidelity_tier = ${tier}`
  // why(perf): the read starts from the person's few open quarantines and reaches the ledger through its session and instance indexes, so a heavy month is never scanned for them; the conversation key is split into its two arms because the COALESCE form cannot use either index.
  // why(invariant): the conversations are distinct before the join, because a conversation can hold an open quarantine row per instance and must be subtracted once.
  return sql`
    WITH q AS (
      SELECT DISTINCT sq.conversation_id
        FROM session_quarantine sq
       WHERE sq.teammate_id = ${teammateId}::uuid
         AND ${OPEN_DISOWNED_QUARANTINE}
    ), rows AS (
      SELECT ar.ts_event, ar.tool, ar.model, ar.token_type, ar.query_source, ar.tokens, ar.cost_usd
        FROM q JOIN attribution_record ar ON ar.claude_session_id = q.conversation_id
       WHERE ar.teammate_id = ${teammateId}::uuid
         AND ar.ts_event >= ${window.startIso}::timestamptz
         AND ar.ts_event <  ${window.endIso}::timestamptz${ofTier}
      UNION ALL
      SELECT ar.ts_event, ar.tool, ar.model, ar.token_type, ar.query_source, ar.tokens, ar.cost_usd
        FROM q JOIN attribution_record ar
          ON ar.instance_id = CASE WHEN q.conversation_id ~ ${UUID_TEXT} THEN q.conversation_id::uuid END
       WHERE ar.claude_session_id IS NULL
         AND ar.teammate_id = ${teammateId}::uuid
         AND ar.ts_event >= ${window.startIso}::timestamptz
         AND ar.ts_event <  ${window.endIso}::timestamptz${ofTier}
    )
    SELECT (ts_event AT TIME ZONE 'UTC')::date::text AS day,
           tool, model, token_type, query_source,
           SUM(tokens) AS tokens,
           SUM(cost_usd) AS cost_usd
      FROM rows
     GROUP BY 1, tool, model, token_type, query_source`
}

export function codexUncertainIntervalStartsBy(day: SQL): SQL {
  return sql`ar.query_source = ${CODEX_THREAD_QUERY_SOURCE}
             AND ar.metadata->>'codex_coverage' = 'uncertain'
             AND left(ar.metadata->>'codex_previous_observed_at', 10) <= (${day})::text`
}

export function codexWorkspaceOtel(keys: {
  teammate: SQL
  day: SQL
  workspace: SQL
  workspaceHash: SQL
}): SQL {
  return sql`
    SELECT SUM(ar.cost_usd) FILTER (WHERE proof.matches_workspace AND proof.has_price) AS workspace_usd,
           SUM(ar.tokens) FILTER (
             WHERE proof.matches_workspace AND ar.token_type IN ('input', 'output', 'cache-read', 'cache-write')
           ) AS workspace_tokens,
           BOOL_OR(proof.matches_workspace) AS has_workspace_usage,
           BOOL_OR(proof.matches_workspace AND NOT proof.has_price) AS unpriced,
           BOOL_OR(
             (ar.billing_lane = 'unknown' AND (proof.hash IS NULL OR proof.hash = ${keys.workspaceHash}))
             OR (ar.billing_lane = 'provider-billed' AND (ar.emitting_org_id IS NULL OR proof.hash IS NULL))
           ) AS uncertain
      FROM attribution_record ar
      CROSS JOIN LATERAL (
        SELECT ar.metadata->>'openai_workspace_hash' AS hash,
               ar.billing_lane = 'provider-billed'
                 AND ar.emitting_org_id = ${keys.workspace}
                 AND ar.metadata->>'openai_workspace_hash' = ${keys.workspaceHash}
                 AND ar.metadata->>'backfill' IS DISTINCT FROM 'true'
                 AND (ar.query_source IS DISTINCT FROM 'codex-thread-usage'
                      OR ar.metadata->>'codex_coverage' = 'same-day') AS matches_workspace,
               ar.metadata->>'cost_availability' IS DISTINCT FROM 'rate-unavailable' AS has_price
      ) proof
     WHERE ar.teammate_id = ${keys.teammate} AND ar.tool = 'codex'
       AND ar.ts_event >= (${keys.day}::timestamp AT TIME ZONE 'UTC')
       AND (ar.ts_event < ((${keys.day} + 1)::timestamp AT TIME ZONE 'UTC')
            OR (ar.ts_event < ((${keys.day} + 2)::timestamp AT TIME ZONE 'UTC')
                AND ${codexUncertainIntervalStartsBy(keys.day)}))
       AND NOT EXISTS (
         SELECT 1 FROM session_quarantine sq
          WHERE sq.teammate_id = ar.teammate_id
            AND sq.conversation_id = COALESCE(ar.claude_session_id, ar.instance_id::text)
            AND sq.resolved_at IS NULL AND sq.reason = 'api-uncorroborated'
       )`
}
