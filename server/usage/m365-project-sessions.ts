import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { SpendWindow } from './complete-spend'

type AnyDb = PostgresJsDatabase<Record<string, unknown>>

export interface M365ProjectSession {
  day: string
  credits: number
  usd: number | null
  firstAt: string | null
  lastAt: string | null
  activity: string | null
}

export const M365_TOP_SESSIONS = 5

export async function m365ProjectSessions(
  db: AnyDb,
  projectId: string,
  window: SpendWindow,
  limit = M365_TOP_SESSIONS,
): Promise<M365ProjectSession[]> {
  const rows = await db.execute<{
    day: string
    credits: string
    usd: string | null
    first_at: string | null
    last_at: string | null
    activity: string | null
  }>(sql`
    SELECT s.day::text AS day, s.credits::text AS credits,
           round(s.credits * public.m365_credit_usd(s.day), 6)::text AS usd,
           to_char(s.first_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS first_at,
           to_char(s.last_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS last_at,
           s.activity
      FROM m365_session s
     WHERE public.m365_usage_visible()
       AND s.project_id = ${projectId}::uuid
       AND s.credits > 0
       AND s.day >= ${window.startIso.slice(0, 10)}::date
       AND s.day <  ${window.endIso.slice(0, 10)}::date
       AND NOT EXISTS (
         SELECT 1 FROM m365_detail_fetch f
          WHERE f.teammate_id = s.teammate_id AND f.day = s.day AND f.overrun)
     ORDER BY s.credits DESC, s.day DESC, s.id
     LIMIT ${limit}`)
  return [...rows].map((r) => ({
    day: r.day,
    credits: Number(r.credits),
    usd: r.usd === null ? null : Number(r.usd),
    firstAt: r.first_at,
    lastAt: r.last_at,
    activity: r.activity,
  }))
}
