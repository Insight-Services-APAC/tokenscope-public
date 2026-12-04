import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'

type Db = PostgresJsDatabase<Record<string, unknown>>

export function m365SessionUsableSql(s: SQL): SQL {
  return sql`(public.m365_usage_visible()
    AND ${s}.credits > 0
    AND NOT EXISTS (
      SELECT 1 FROM m365_detail_fetch f
       WHERE f.teammate_id = ${s}.teammate_id AND f.day = ${s}.day AND f.overrun))`
}

export function m365SessionCostSql(s: SQL): SQL {
  return sql`COALESCE(round(${s}.credits * public.m365_credit_usd(${s}.day), 6), 0)`
}

export async function m365SessionIsUsable(tx: Pick<Db, 'execute'>, teammateId: string, sessionId: string): Promise<boolean> {
  const rows = [
    ...(await tx.execute<{ ok: number }>(sql`
      SELECT 1 AS ok FROM m365_session s
       WHERE s.id = ${sessionId}::uuid AND s.teammate_id = ${teammateId}::uuid AND ${m365SessionUsableSql(sql`s`)}`)),
  ]
  return rows.length > 0
}
