export const BASE_ALLOWANCE_SETTING = 'NUXT_BASE_ALLOWANCE_USD'
export const BASE_ALLOWANCE_SOFT_NOTE = 'Soft: it alerts, it never blocks.'
export const BASE_ALLOWANCE_MAX_USD = 100_000

export interface BaseAllowanceReading {
  value_usd: number
  setting: typeof BASE_ALLOWANCE_SETTING
  default_usd: number
  built_in_usd: number
  from_setting: boolean
  saved_at: string | null
}

export function baseAllowanceProblem(value: number | null | undefined): string | null {
  if (value === null || value === undefined || typeof value !== 'number' || !Number.isFinite(value)) return 'Enter an amount.'
  if (value < 0) return 'Use 0 or more.'
  if (value > BASE_ALLOWANCE_MAX_USD) return `Use at most $${BASE_ALLOWANCE_MAX_USD.toLocaleString('en-AU')}.`
  if (Math.abs(Math.round(value * 100) - value * 100) > 1e-6) return 'Use whole cents.'
  return null
}
