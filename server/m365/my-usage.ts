// why(rls): RLS does not run for the app connection, so every statement is scoped to the caller by teammate_id.
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { addDays } from './days'
import { connectedTenant, readStates } from './tenant'

type Db = PostgresJsDatabase<Record<string, unknown>>

export type M365MyDayState = 'complete' | 'filling' | 'missing'

export interface M365MySession {
  id: string
  day: string
  firstAt: string | null
  lastAt: string | null
  credits: number
  usd: number | null
  projectId: string | null
  projectCode: string | null
  projectName: string | null
  noProject: boolean
  activity: string | null
}

export interface M365MyUsage {
  coverage: 'per-person' | 'company' | 'none'
  window: { from: string; to: string }
  credits: number
  usd: number | null
  unpricedMonths: string[]
  days: { day: string; state: M365MyDayState; credits: number | null }[]
  sessions: M365MySession[]
  sessionCount: number
}

export const M365_MY_SESSIONS_SHOWN = 10

export async function myM365Usage(
  db: Db,
  teammateId: string,
  window: { from: string; to: string },
  today: string,
): Promise<M365MyUsage> {
  const lastDay = addDays(today, -1)
  const to = window.to < lastDay ? window.to : lastDay
  const from = window.from
  const tenant = await connectedTenant(db)
  const people = (await readStates(db)).find((r) => r.read === 'people')
  const coverage: M365MyUsage['coverage'] = !tenant
    ? 'none'
    // why(invariant): a failed read keeps what was read before, and a day without an answer already shows as missing; only a refused or never answered read means there are no figures per person.
    : people != null && people.permission !== 'missing' && people.lastGoodAt != null
      ? 'per-person'
      : 'company'
  const empty: M365MyUsage = { coverage, window: { from, to }, credits: 0, usd: null, unpricedMonths: [], days: [], sessions: [], sessionCount: 0 }
  if (coverage !== 'per-person' || from > to) return empty

  const dayRows = [
    ...(await db.execute<{ day: string; state: string | null; credits: string | null }>(sql`
      SELECT g.day::date::text AS day, ud.state, pd.credits::text AS credits
        FROM generate_series(${from}::date, ${to}::date, interval '1 day') AS g(day)
        LEFT JOIN m365_user_day ud ON ud.day = g.day::date
        LEFT JOIN m365_person_day pd ON pd.teammate_id = ${teammateId}::uuid AND pd.day = g.day::date
       ORDER BY g.day`)),
  ]
  const days = dayRows.map((r) => {
    const state: M365MyDayState = r.state === 'complete' ? 'complete' : r.state === 'provisional' ? 'filling' : 'missing'
    return { day: r.day, state, credits: state === 'missing' ? null : Number(r.credits ?? 0) }
  })

  const [money] = [
    ...(await db.execute<{ credits: string; usd: string; unpriced: string[] | null }>(sql`
      SELECT COALESCE(sum(pd.credits), 0)::text AS credits,
             COALESCE(sum(round(pd.credits * public.m365_credit_usd(pd.day), 6)), 0)::text AS usd,
             array_agg(DISTINCT to_char(pd.day, 'YYYY-MM') ORDER BY to_char(pd.day, 'YYYY-MM'))
               FILTER (WHERE pd.credits > 0 AND public.m365_credit_usd(pd.day) IS NULL) AS unpriced
        FROM m365_person_day pd
        JOIN m365_user_day ud ON ud.day = pd.day AND ud.state IN ('provisional', 'complete')
       WHERE pd.teammate_id = ${teammateId}::uuid AND pd.day BETWEEN ${from}::date AND ${to}::date`)),
  ]
  const unpricedMonths = money?.unpriced ?? []

  const sessionRows = [
    ...(await db.execute<{
      id: string
      day: string
      first_at: string | null
      last_at: string | null
      credits: string
      usd: string | null
      project_id: string | null
      project_code: string | null
      project_name: string | null
      no_project: boolean
      activity: string | null
      total: string
    }>(sql`
      SELECT s.id::text AS id, s.day::text AS day,
             to_char(s.first_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS first_at,
             to_char(s.last_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS last_at,
             s.credits::text AS credits,
             round(s.credits * public.m365_credit_usd(s.day), 6)::text AS usd,
             s.project_id::text AS project_id, p.code AS project_code, p.display_name AS project_name,
             (s.project_basis IS NOT DISTINCT FROM 'person-none' OR s.dismissed_at IS NOT NULL) AS no_project,
             s.activity,
             count(*) OVER ()::text AS total
        FROM m365_session s
        LEFT JOIN project p ON p.id = s.project_id
       WHERE s.teammate_id = ${teammateId}::uuid
         AND s.day BETWEEN ${from}::date AND ${to}::date
         AND s.credits > 0
         AND NOT EXISTS (SELECT 1 FROM m365_detail_fetch f WHERE f.teammate_id = s.teammate_id AND f.day = s.day AND f.overrun)
       ORDER BY s.credits DESC, s.day DESC, s.id
       LIMIT ${M365_MY_SESSIONS_SHOWN}`)),
  ]

  return {
    coverage,
    window: { from, to },
    credits: Number(money?.credits ?? 0),
    usd: unpricedMonths.length ? null : Number(money?.usd ?? 0),
    unpricedMonths,
    days,
    sessions: sessionRows.map((r) => ({
      id: r.id,
      day: r.day,
      firstAt: r.first_at,
      lastAt: r.last_at,
      credits: Number(r.credits),
      usd: r.usd == null ? null : Number(r.usd),
      projectId: r.project_id,
      projectCode: r.project_code,
      projectName: r.project_name,
      noProject: r.no_project,
      activity: r.activity,
    })),
    sessionCount: Number(sessionRows[0]?.total ?? 0),
  }
}
