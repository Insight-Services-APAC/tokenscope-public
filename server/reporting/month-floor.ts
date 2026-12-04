import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { unitUsageFloor } from '../usage/usage-unit-daily'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export const MONTH_FLOOR_TTL_MS = 5 * 60_000

const DEFAULT_TTL_MS = process.env.VITEST === 'true' ? 0 : MONTH_FLOOR_TTL_MS

const MAX_ENTRIES = 256

interface Entry {
  value: string | null
  at: number
}
const cache = new Map<string, Entry>()

// why(perf): concurrent cold loads for one scope share one in-flight scan; cleared on settle so a rejection is not cached.
const inflight = new Map<string, Promise<string | null>>()

export function resetMonthFloorCache(): void {
  cache.clear()
  inflight.clear()
}

export function monthFloorCacheSize(): number {
  return cache.size
}

export interface MonthFloorScope {
  key: string
  where: SQL | null
  units?: SQL
}

export async function reportMonthFloor(
  tx: Tx,
  scope: MonthFloorScope,
  opts: { now?: number; ttlMs?: number } = {},
): Promise<string | null> {
  const now = opts.now ?? Date.now()
  const ttl = opts.ttlMs ?? DEFAULT_TTL_MS
  const hit = cache.get(scope.key)
  if (hit && now - hit.at < ttl) return hit.value

  const running = inflight.get(scope.key)
  if (running) return running

  const load = loadFloor(tx, scope)
    .then((value) => {
      if (!cache.has(scope.key) && cache.size >= MAX_ENTRIES) {
        const oldest = cache.keys().next()
        if (!oldest.done) cache.delete(oldest.value)
      }
      cache.set(scope.key, { value, at: now })
      return value
    })
    .finally(() => {
      inflight.delete(scope.key)
    })
  inflight.set(scope.key, load)
  return load
}

// why(perf): read the day rollup, not the raw lane; its (teammate_id, day) index answers MIN(day) in milliseconds.
async function loadFloor(tx: Tx, scope: MonthFloorScope): Promise<string | null> {
  const rows = await tx.execute<{ floor_month: string | null }>(
    scope.units
      ? unitUsageFloor(scope.units)
      : scope.where
      ? sql`SELECT to_char(MIN(day), 'YYYY-MM') AS floor_month
              FROM v_usage_rollup_current u
             WHERE ${scope.where}`
      : sql`SELECT to_char(MIN(day), 'YYYY-MM') AS floor_month
              FROM usage_rollup_daily u`,
  )
  return [...rows][0]?.floor_month ?? null
}

export async function confirmBelowFloor(
  tx: Tx,
  scope: MonthFloorScope,
  month: string,
): Promise<string | null> {
  const fresh = await loadFloor(tx, scope)
  cache.set(scope.key, { value: fresh, at: Date.now() })
  return fresh && month < fresh ? fresh : null
}

// why(perf): the floor view avoids scanning the whole estate; the retirement proof reads the same view (the reports meta route reads it inside its own single statement).
export async function usageMonthFloor(tx: Tx): Promise<string | null> {
  const [row] = [...(await tx.execute<{ usage: string | null }>(sql`SELECT (SELECT month_floor FROM v_usage_month_floor) AS usage`))]
  return row?.usage ?? null
}
