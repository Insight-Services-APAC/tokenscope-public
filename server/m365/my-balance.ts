import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { userServiceBalances, type M365Outcome, type ServiceBalanceRow } from '../azure/m365-cost'
import type { GraphCallOptions } from '../azure/directory'
import { connectedTenant } from './tenant'

type Db = PostgresJsDatabase<Record<string, unknown>>

export const M365_BALANCE_CACHE_MS = 15 * 60_000

export interface M365MyServiceBalance {
  serviceId: string
  limit: number | null
  consumed: number | null
  remaining: number | null
  allowed: boolean | null
  reason: string | null
}

export type M365MyBalance =
  | { state: 'none' }
  | { state: 'not-found' }
  | { state: 'missing' | 'denied' | 'failed'; readAt: string }
  | {
      state: 'ok'
      readAt: string
      resetsOn: string
      limit: { value: number; consumed: number | null; remaining: number | null; serviceId: string } | null
      stopped: boolean
      services: M365MyServiceBalance[]
    }

type BalanceCall = (userId: string, call?: GraphCallOptions) => Promise<M365Outcome<ServiceBalanceRow>>

function nextMonthStart(today: string): string {
  const y = Number(today.slice(0, 4))
  const m = Number(today.slice(5, 7))
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10)
}

export function summariseBalance(rows: readonly ServiceBalanceRow[], readAt: string, today: string): M365MyBalance {
  const services: M365MyServiceBalance[] = rows.map((r) => ({
    serviceId: r.serviceId,
    limit: r.configuredPerUserLimit ?? null,
    consumed: r.consumedQuantity ?? null,
    remaining: r.remainingQuantity ?? null,
    allowed: r.isConsumptionAllowed ?? null,
    reason: r.accessDecisionReason ?? null,
  }))
  const limited = services
    .filter((s): s is M365MyServiceBalance & { limit: number } => s.limit != null)
    .sort((a, b) => a.limit - b.limit || a.serviceId.localeCompare(b.serviceId))
  const lowest = limited[0]
  return {
    state: 'ok',
    readAt,
    resetsOn: nextMonthStart(today),
    limit: lowest ? { value: lowest.limit, consumed: lowest.consumed, remaining: lowest.remaining, serviceId: lowest.serviceId } : null,
    stopped: services.some((s) => s.allowed === false),
    services,
  }
}

async function msUserId(db: Db, teammateId: string): Promise<string | null> {
  const [r] = await db.execute<{ id: string | null }>(sql`
    SELECT COALESCE(
      (SELECT m.ms_user_id FROM m365_person_map m WHERE m.teammate_id = ${teammateId}::uuid ORDER BY m.mapped_at DESC, m.ms_user_id LIMIT 1),
      (SELECT t.entra_oid FROM teammate t WHERE t.id = ${teammateId}::uuid)
    ) AS id`)
  return r?.id ?? null
}

export type WithTx = <T>(fn: (tx: Db) => Promise<T>) => Promise<T>

export async function myM365Balance(
  withTx: WithTx,
  teammateId: string,
  today: string,
  opts: { nowMs: number; call?: BalanceCall },
): Promise<M365MyBalance> {
  const nowMs = opts.nowMs
  const first: { done: M365MyBalance } | { id: string } = await withTx(async (db) => {
    if (!(await connectedTenant(db))) return { done: { state: 'none' } as M365MyBalance }
    const [cached] = await db.execute<{ read_at: string; outcome: 'ok' | 'missing' | 'denied' | 'failed'; payload: ServiceBalanceRow[] | null; fresh: boolean }>(sql`
      SELECT to_char(read_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS read_at, outcome, payload,
             read_at > ${new Date(nowMs - M365_BALANCE_CACHE_MS).toISOString()}::timestamptz AS fresh
        FROM m365_balance_cache WHERE teammate_id = ${teammateId}::uuid`)
    if (cached?.fresh) {
      return {
        done: cached.outcome === 'ok' ? summariseBalance(cached.payload ?? [], cached.read_at, today) : ({ state: cached.outcome, readAt: cached.read_at } as M365MyBalance),
      }
    }
    const id = await msUserId(db, teammateId)
    return id ? { id } : { done: { state: 'not-found' } as M365MyBalance }
  })
  if ('done' in first) return first.done

  const out = await (opts.call ?? userServiceBalances)(first.id)
  const outcome = out.kind === 'ok' ? 'ok' : out.kind === 'missing' ? 'missing' : out.kind === 'denied' ? 'denied' : 'failed'
  const readAt = new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
  if (out.kind !== 'throttled') {
    const payload = out.kind === 'ok' ? JSON.stringify(out.rows) : null
    await withTx((db) =>
      db.execute(sql`
        INSERT INTO m365_balance_cache (teammate_id, read_at, outcome, payload)
        VALUES (${teammateId}::uuid, ${readAt}::timestamptz, ${outcome}, ${payload}::jsonb)
        ON CONFLICT (teammate_id) DO UPDATE SET read_at = EXCLUDED.read_at, outcome = EXCLUDED.outcome, payload = EXCLUDED.payload`),
    )
  }
  if (out.kind === 'ok') return summariseBalance(out.rows, readAt, today)
  return { state: out.kind === 'missing' ? 'missing' : out.kind === 'denied' ? 'denied' : 'failed', readAt }
}
