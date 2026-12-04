import { sql, type SQL } from 'drizzle-orm'

export function conversationKeyExpr(tableRef = 'ar'): SQL {
  if (!/^[a-z_][a-z0-9_]*$/i.test(tableRef)) {
    throw new Error(`conversation-key: unsafe tableRef ${JSON.stringify(tableRef)}`)
  }
  return sql.raw(`COALESCE(${tableRef}.claude_session_id, ${tableRef}.instance_id::text)`)
}

// why(perf): an OR of two indexable equalities, because COALESCE(...) = key cannot be served by any attribution_record index.
export function unallocatedConversationSpendExpr(keyExpr: SQL, teammateExpr: SQL): SQL {
  return sql`COALESCE((
    SELECT SUM(ar.cost_usd) FROM attribution_record ar
     WHERE ar.teammate_id = ${teammateExpr}
       AND ar.project_id IS NULL
       AND (ar.claude_session_id = ${keyExpr}
            OR (ar.claude_session_id IS NULL AND ar.instance_id::text = ${keyExpr}))
  ), 0)`
}
