import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'

type Db = Pick<PostgresJsDatabase<Record<string, unknown>>, 'execute'>

export const M365_DIAGNOSTIC_MONTHS = 3

export interface M365MonthSums {
  month: string
  daysLoaded: number
  serviceCredits: number
  fundingCredits: number | null
  difference: number | null
  repeatedRowsDropped: number
}

export interface M365DaySum {
  day: string
  state: string
  serviceCredits: number | null
  repeatedRowsDropped: number
}

export interface M365DiagnosticSums {
  months: M365MonthSums[]
  days: M365DaySum[]
}

const nextMonth = (month: string): string => {
  const d = new Date(`${month}-01T00:00:00Z`)
  d.setUTCMonth(d.getUTCMonth() + 1)
  return d.toISOString().slice(0, 7)
}
const previousMonth = (month: string): string => {
  const d = new Date(`${month}-01T00:00:00Z`)
  d.setUTCMonth(d.getUTCMonth() - 1)
  return d.toISOString().slice(0, 7)
}

export async function diagnosticSums(db: Db, month: string): Promise<M365DiagnosticSums> {
  const first = Array.from({ length: M365_DIAGNOSTIC_MONTHS - 1 }).reduce<string>((m) => previousMonth(m), month)
  const from = `${first}-01`
  const to = `${nextMonth(month)}-01`
  const [dayRows, fundingRows] = await Promise.all([
    db.execute<{ day: string; state: string; credits: string | null; dup: number }>(sql`
      SELECT d.day::text AS day, d.state, d.dup_rows_dropped AS dup,
             CASE WHEN d.state IN ('provisional', 'complete') THEN coalesce(sum(u.credits), 0)::text END AS credits
        FROM m365_service_day d LEFT JOIN m365_service_usage u ON u.day = d.day
       WHERE d.day >= ${from}::date AND d.day < ${to}::date
       GROUP BY d.day, d.state, d.dup_rows_dropped ORDER BY d.day`),
    db.execute<{ month: string; credits: string }>(sql`
      SELECT to_char(month, 'YYYY-MM') AS month, sum(credits)::text AS credits
        FROM m365_funding_month WHERE month >= ${from}::date AND month < ${to}::date GROUP BY 1`),
  ])
  const funding = new Map([...fundingRows].map((r) => [r.month, Number(r.credits)]))
  const days = [...dayRows].map((r) => ({
    day: r.day,
    state: r.state,
    serviceCredits: r.credits === null ? null : Number(r.credits),
    repeatedRowsDropped: Number(r.dup),
  }))
  const months: M365MonthSums[] = []
  for (let m = month; m >= first; m = previousMonth(m)) {
    const mine = days.filter((d) => d.day.startsWith(m))
    const loaded = mine.filter((d) => d.serviceCredits !== null)
    const serviceCredits = Math.round(loaded.reduce((a, d) => a + (d.serviceCredits ?? 0), 0))
    const funded = funding.get(m)
    const fundingCredits = funded === undefined ? null : Math.round(funded)
    months.push({
      month: m,
      daysLoaded: loaded.length,
      serviceCredits,
      fundingCredits,
      difference: fundingCredits === null ? null : serviceCredits - fundingCredits,
      repeatedRowsDropped: mine.reduce((a, d) => a + d.repeatedRowsDropped, 0),
    })
  }
  return { months, days: days.filter((d) => d.day.startsWith(month)) }
}
