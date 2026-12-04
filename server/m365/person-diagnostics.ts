import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { limitRead, type M365LimitRead } from './limit-count'

type Db = Pick<PostgresJsDatabase<Record<string, unknown>>, 'execute'>

export interface M365PersonDiagnostics {
  days: { complete: number; provisional: number; missing: number; unavailable: number }
  people: number
  credits: number
  notIngested: { people: number; credits: number }
  overrunDays: number
  sessionReadsQueued: number
  limits: M365LimitRead
}

export async function personDiagnostics(db: Db, monthStart: string, today: string): Promise<M365PersonDiagnostics> {
  const [dRows, fRows, limits] = await Promise.all([
    db.execute<{
      complete: number; provisional: number; missing: number; unavailable: number
      people: number; credits: string; ni_people: number; ni_credits: string
    }>(sql`
      SELECT count(*) FILTER (WHERE state = 'complete')::int AS complete,
             count(*) FILTER (WHERE state = 'provisional')::int AS provisional,
             count(*) FILTER (WHERE state = 'missing')::int AS missing,
             count(*) FILTER (WHERE state = 'unavailable')::int AS unavailable,
             COALESCE(max(people), 0)::int AS people,
             COALESCE(sum(credits), 0)::text AS credits,
             COALESCE(max(not_ingested), 0)::int AS ni_people,
             COALESCE(sum(not_ingested_credits), 0)::text AS ni_credits
        FROM m365_user_day WHERE day >= ${monthStart}::date AND day < ${today}::date`),
    db.execute<{ overrun: number; queued: number }>(sql`
      SELECT (SELECT count(DISTINCT day) FROM m365_detail_fetch WHERE overrun AND day >= ${monthStart}::date)::int AS overrun,
             (SELECT count(*) FROM m365_detail_fetch WHERE state = 'pending')::int AS queued`),
    limitRead(db),
  ])
  const [d] = [...dRows]
  const [f] = [...fRows]
  return {
    days: { complete: d?.complete ?? 0, provisional: d?.provisional ?? 0, missing: d?.missing ?? 0, unavailable: d?.unavailable ?? 0 },
    people: d?.people ?? 0,
    credits: Number(d?.credits ?? 0),
    notIngested: { people: d?.ni_people ?? 0, credits: Number(d?.ni_credits ?? 0) },
    overrunDays: f?.overrun ?? 0,
    sessionReadsQueued: f?.queued ?? 0,
    limits,
  }
}
