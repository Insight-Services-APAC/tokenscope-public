import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { isPlatformAdmin } from '../../shared/auth/roles'

type Db = PostgresJsDatabase<Record<string, unknown>>

export const BASE_ALLOWANCE_DEFAULT_USD = 100
export const BASE_ALLOWANCE_KEY = 'allowance.base_usd'

export function defaultBaseAllowanceUsd(): number {
  const parsed = Number(process.env.NUXT_BASE_ALLOWANCE_USD)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : BASE_ALLOWANCE_DEFAULT_USD
}

export interface SavedBaseAllowance {
  value_usd: number
  saved_at: string
}

export async function savedBaseAllowance(db: Db): Promise<SavedBaseAllowance | null> {
  const rows = await db.execute<{ value_numeric: string; saved_at: string }>(sql`
    SELECT value_numeric::text AS value_numeric,
           to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS saved_at
      FROM governance_setting
     WHERE key = ${BASE_ALLOWANCE_KEY} AND scope_type = 'platform'
     LIMIT 1`)
  const row = [...rows][0]
  return row ? { value_usd: Number(row.value_numeric), saved_at: row.saved_at } : null
}

const requestAllowance = new WeakMap<object, number | null>()

export const savedAllowanceColumnSql = sql`(SELECT value_numeric::text FROM governance_setting
       WHERE key = ${BASE_ALLOWANCE_KEY} AND scope_type = 'platform' LIMIT 1) AS base_allowance_usd`

export function rememberRequestAllowance(tx: object, saved: string | null | undefined): void {
  if (saved === undefined) return
  requestAllowance.set(tx, saved === null ? null : Number(saved))
}

export function shareRequestAllowance(from: object, to: object): void {
  if (requestAllowance.has(from)) requestAllowance.set(to, requestAllowance.get(from)!)
}

export function forgetRequestAllowance(tx: object): void {
  requestAllowance.delete(tx)
}

// why(perf): a request's transaction already read the saved figure in its context statement, so hot routes pay no extra statement and every server reads it live.
export async function baseAllowanceUsd(db: Db): Promise<number> {
  const saved = requestAllowance.has(db) ? requestAllowance.get(db)! : (await savedBaseAllowance(db))?.value_usd ?? null
  return saved ?? defaultBaseAllowanceUsd()
}

// why(rbac): the allowance is one figure for every region, so only an Admin of all regions changes it.
export function requireAllowanceAdmin(role: string): void {
  if (isPlatformAdmin(role)) return
  throw createError({
    statusCode: 403,
    statusMessage: 'Forbidden',
    data: {
      type: 'https://tokenscope.example.com/errors/forbidden',
      title: 'Forbidden',
      status: 403,
      detail: 'The base allowance covers every region, so only an Admin of all regions can change it.',
    },
  })
}
