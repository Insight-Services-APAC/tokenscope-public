import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { FY_START_DEFAULT, FY_START_ENV, isFyStartMonth } from '../../shared/reports/financial-year'

type AnyDb = PostgresJsDatabase<Record<string, unknown>>

let warnedInvalid = false

export function resetFyStartLogForTests(): void {
  warnedInvalid = false
}

export function installFyStartMonth(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[FY_START_ENV]
  if (raw === undefined || raw.trim() === '') return FY_START_DEFAULT
  const n = Number(raw)
  if (isFyStartMonth(n)) return n
  if (!warnedInvalid) {
    warnedInvalid = true
    console.warn(`[financial-year] ${FY_START_ENV} must be a month number from 1 to 12; using ${FY_START_DEFAULT}.`)
  }
  return FY_START_DEFAULT
}

export async function storedFyStartMonth(db: AnyDb): Promise<number | null> {
  const rows = await db.execute<{ start_month: number }>(sql`SELECT start_month::int AS start_month FROM financial_year_setting WHERE key = 'policy'`)
  const r = [...rows][0]
  return r ? Number(r.start_month) : null
}

export async function fyStartMonth(db: AnyDb, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  return (await storedFyStartMonth(db)) ?? installFyStartMonth(env)
}
