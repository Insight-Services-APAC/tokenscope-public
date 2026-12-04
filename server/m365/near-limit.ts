import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { clearUnseen, reportCondition, startRun } from '../alerts/engine'
import { addDays } from './days'
import { limitAsOf, limitRead, personLimitsSql } from './limit-count'

type Db = PostgresJsDatabase<Record<string, unknown>>

export const M365_NEAR_LIMIT_SHARE = 0.8
const KIND = 'm365-near-limit' as const

export async function nearLimitsStale(db: Db, today: string): Promise<boolean> {
  const [r] = [
    ...(await db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM alert_condition
       WHERE kind = ${KIND} AND cleared_at IS NULL AND subject_key NOT LIKE ${`%:${today.slice(0, 7)}`}`)),
  ]
  return Number(r?.n ?? 0) > 0
}

export async function evaluateNearLimits(db: Db, today: string): Promise<{ open: number; cleared: number }> {
  const runStarted = await startRun(db)
  const month = today.slice(0, 7)
  const monthStart = `${month}-01`
  const lastDay = addDays(today, -1)
  const read = await limitRead(db)
  const asOf = read.readable && lastDay >= monthStart ? await limitAsOf(db, monthStart, lastDay) : null
  let open = 0
  if (asOf) {
    const signedIn = sql`(SELECT t.id AS teammate_id FROM teammate t WHERE t.signed_in_at IS NOT NULL)`
    const rows = [
      ...(await db.execute<{ teammate_id: string; credits: string; lowest: string | null; limits: number; lowest_known: string | null; region_id: string | null }>(sql`
        SELECT l.teammate_id::text AS teammate_id, l.credits::text AS credits, l.lowest::text AS lowest, l.limits::int AS limits,
               l.lowest_known::text AS lowest_known, t.region_id::text AS region_id
          FROM (${personLimitsSql(monthStart, asOf, signedIn)}) l
          JOIN teammate t ON t.id = l.teammate_id`)),
    ]
    for (const r of rows) {
      const credits = Number(r.credits)
      const limit = r.lowest != null && r.limits === 1 ? Number(r.lowest) : r.lowest_known != null ? Number(r.lowest_known) : null
      if (limit == null || limit <= 0 || credits < M365_NEAR_LIMIT_SHARE * limit) continue
      const pct = Math.min(999, Math.floor((credits / limit) * 100))
      await reportCondition(
        db,
        KIND,
        { key: `${KIND}:${r.teammate_id}:${month}`, teammateId: r.teammate_id, regionId: r.region_id },
        {
          line: `${pct}% of your Microsoft 365 Copilot limit used this month, by TokenScope's count`,
          month,
          credits,
          limit,
          as_of: asOf,
        },
      )
      open++
    }
  }
  const cleared = await clearUnseen(db, KIND, runStarted)
  return { open, cleared }
}
