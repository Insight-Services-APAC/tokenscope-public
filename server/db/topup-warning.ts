import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import {
  TOPUP_WARN_DEFAULT_USD,
  TOPUP_WARN_ENV,
  TopupWarnUsdSchema,
} from '../../shared/override-warnings'

type AnyDb = PostgresJsDatabase<Record<string, unknown>>

let warnedInvalid = false

export function resetTopupWarnLogForTests(): void {
  warnedInvalid = false
}

export function installTopupWarnUsd(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[TOPUP_WARN_ENV]
  if (raw === undefined || raw.trim() === '') return TOPUP_WARN_DEFAULT_USD
  const n = Number(raw)
  const ok = TopupWarnUsdSchema.safeParse(n).success
  if (ok) return n
  if (!warnedInvalid) {
    warnedInvalid = true
    console.warn(`[topup-warning] ${TOPUP_WARN_ENV} must be whole US dollars from 1 to 1000000; using ${TOPUP_WARN_DEFAULT_USD}.`)
  }
  return TOPUP_WARN_DEFAULT_USD
}

export async function storedTopupWarnUsd(db: AnyDb): Promise<number | null> {
  const rows = await db.execute<{ warn_usd: string }>(sql`SELECT warn_usd::text AS warn_usd FROM topup_warning_setting WHERE key = 'policy'`)
  const r = [...rows][0]
  return r ? Number(r.warn_usd) : null
}

export async function topupWarnUsd(db: AnyDb, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  return (await storedTopupWarnUsd(db)) ?? installTopupWarnUsd(env)
}
