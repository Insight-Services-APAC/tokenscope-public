import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { BASE_ALLOWANCE_SETTING, type BaseAllowanceReading } from '../../shared/usage/base-allowance'
import { BASE_ALLOWANCE_DEFAULT_USD, defaultBaseAllowanceUsd, savedBaseAllowance } from './base-allowance'

type Db = PostgresJsDatabase<Record<string, unknown>>

export async function baseAllowanceReading(db: Db): Promise<BaseAllowanceReading> {
  const parsed = Number(process.env[BASE_ALLOWANCE_SETTING])
  const saved = await savedBaseAllowance(db)
  const defaultUsd = defaultBaseAllowanceUsd()
  return {
    value_usd: saved?.value_usd ?? defaultUsd,
    setting: BASE_ALLOWANCE_SETTING,
    default_usd: defaultUsd,
    built_in_usd: BASE_ALLOWANCE_DEFAULT_USD,
    from_setting: Number.isFinite(parsed) && parsed >= 0,
    saved_at: saved?.saved_at ?? null,
  }
}
