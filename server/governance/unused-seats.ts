import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { resolveCopilotRatePlan } from './copilot-rate-plan'

type Db = PostgresJsDatabase<typeof schema>

const DAY_MS = 86_400_000

export type SeatUseState = 'active' | 'unused' | 'age-unknown'

export function classifySeat(
  seat: { lastActivityAt: Date | null; createdAt: Date | null },
  now: Date,
  windowDays: number,
): SeatUseState {
  const cutoff = now.getTime() - windowDays * DAY_MS
  if (seat.lastActivityAt) return seat.lastActivityAt.getTime() < cutoff ? 'unused' : 'active'
  if (seat.createdAt) return seat.createdAt.getTime() < cutoff ? 'unused' : 'active'
  return 'age-unknown'
}

export interface UnusedSeat {
  enterpriseSlug: string
  githubLogin: string
  teammateId: string | null
  person: string
  lastActivityAt: string | null
  createdAt: string | null
  monthlyCostUsd: number | null
}

export interface UnusedSeatsResult {
  windowDays: number
  seatsTotal: number
  unused: UnusedSeat[]
  unusedCount: number
  // why(invariant): null when any unused seat has no price on its rate plan; a missing price is unknown, never $0 (spec: nothing is invented).
  unusedMonthlyCostUsd: number | null
  ageUnknown: UnusedSeat[]
  ageUnknownCount: number
}

// why(rbac): the read is unscoped and names every enterprise's seats, so a caller that exposes it must gate the role.
export async function unusedSeats(db: Db, args: { now: Date; windowDays?: number }): Promise<UnusedSeatsResult> {
  const windowDays = args.windowDays ?? 30
  const rows = await db.execute<{
    enterprise_id: string
    enterprise_slug: string
    github_login: string
    teammate_id: string | null
    display_name: string | null
    last_activity_at: Date | null
    created_at: Date | null
  }>(sql`
    SELECT r.provider_enterprise_id::text AS enterprise_id, pe.external_id AS enterprise_slug,
           r.github_login, r.teammate_id::text AS teammate_id, t.display_name,
           r.last_activity_at, r.created_at
      FROM copilot_seat_roster r
      JOIN provider_enterprise pe ON pe.id = r.provider_enterprise_id
      LEFT JOIN teammate t ON t.id = r.teammate_id
     ORDER BY pe.external_id, r.github_login
  `)
  const periodMonth = `${args.now.getUTCFullYear()}-${String(args.now.getUTCMonth() + 1).padStart(2, '0')}`
  const priceByEnterprise = new Map<string, number | null>()
  for (const id of new Set(rows.map((r) => r.enterprise_id))) {
    const plan = await resolveCopilotRatePlan(db, { providerEnterpriseId: id, periodMonth })
    priceByEnterprise.set(id, plan.flatSeatPriceUsd)
  }

  const unused: UnusedSeat[] = []
  const ageUnknown: UnusedSeat[] = []
  for (const r of rows) {
    const lastActivityAt = r.last_activity_at ? new Date(r.last_activity_at) : null
    const createdAt = r.created_at ? new Date(r.created_at) : null
    const state = classifySeat({ lastActivityAt, createdAt }, args.now, windowDays)
    if (state === 'active') continue
    const seat: UnusedSeat = {
      enterpriseSlug: r.enterprise_slug,
      githubLogin: r.github_login,
      teammateId: r.teammate_id,
      person: r.display_name ?? r.github_login,
      lastActivityAt: lastActivityAt?.toISOString() ?? null,
      createdAt: createdAt?.toISOString() ?? null,
      monthlyCostUsd: priceByEnterprise.get(r.enterprise_id) ?? null,
    }
    ;(state === 'unused' ? unused : ageUnknown).push(seat)
  }
  const priced = unused.every((s) => s.monthlyCostUsd !== null)
  const unusedMonthlyCostUsd = unused.reduce((sum, s) => sum + (s.monthlyCostUsd ?? 0), 0)
  return {
    windowDays,
    seatsTotal: rows.length,
    unused,
    unusedCount: unused.length,
    unusedMonthlyCostUsd: priced ? Math.round(unusedMonthlyCostUsd * 100) / 100 : null,
    ageUnknown,
    ageUnknownCount: ageUnknown.length,
  }
}
