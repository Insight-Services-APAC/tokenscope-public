import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { M365_COPILOT_TOOL } from '../../shared/usage/microsoft-surface'
import { providerPredicate, type BilledCostClass, type BilledProvider } from './billed-classes'
import type { BilledWindow } from './billed-unit-reader'

type Db = PostgresJsDatabase<Record<string, unknown>>

export interface BilledMonthRow {
  month: string
  provider: 'anthropic' | 'github'
  costClass: BilledCostClass
  usd: number
  seats: number | null
  complete: boolean
}

// why(rbac): company-wide series for the platform audience only; a Business Unit owner never calls these.
export async function billedMonthly(db: Db, window: BilledWindow): Promise<BilledMonthRow[]> {
  const rows = await db.execute<{
    month: string
    provider: 'anthropic' | 'github'
    cost_class: BilledCostClass
    usd: string
    seats: string | null
    complete: boolean
  }>(sql`
    SELECT to_char(date_trunc('month', b.day), 'YYYY-MM') AS month,
           CASE WHEN ${providerPredicate('github', sql`b.tool`)} THEN 'github' ELSE 'anthropic' END AS provider,
           b.cost_class, SUM(b.amount_usd)::text AS usd, MAX(b.seats)::text AS seats, bool_and(b.complete) AS complete
      FROM billed_unit_daily b
     WHERE b.day >= ${window.from}::date AND b.day < ${window.to}::date
       AND b.cost_class IN ('metered', 'seat', 'unclassified')
       AND b.tool <> ${M365_COPILOT_TOOL}
     GROUP BY 1, 2, b.cost_class
     ORDER BY 1, 2, b.cost_class`)
  return [...rows].map((r) => ({
    month: r.month,
    provider: r.provider,
    costClass: r.cost_class,
    usd: Number(r.usd),
    seats: r.seats === null ? null : Number(r.seats),
    complete: r.complete,
  }))
}

export interface BilledDayRow {
  day: string
  usd: number
}

// why(rbac): company-wide Anthropic day rows for the platform audience only.
export async function billedAnthropicDaily(db: Db, window: BilledWindow): Promise<BilledDayRow[]> {
  const rows = await db.execute<{ day: string; usd: string }>(sql`
    SELECT b.day::text AS day, SUM(b.amount_usd)::text AS usd
      FROM billed_unit_daily b
     WHERE b.day >= ${window.from}::date AND b.day < ${window.to}::date
       AND b.grain = 'day' AND b.cost_class = 'metered'
       AND ${providerPredicate('anthropic' satisfies BilledProvider, sql`b.tool`)}
     GROUP BY b.day ORDER BY b.day`)
  return [...rows].map((r) => ({ day: r.day, usd: Number(r.usd) }))
}

export interface MicrosoftMonthRow {
  month: string
  lineUsd: number | null
  lineCredits: number | null
  unitsIndicativeUsd: number
  signedUsd: number | null
  unallocatedUsd: number | null
  incomplete: boolean
}

// why(rbac): the Microsoft rows are readable only while the m365-copilot switch is on, and the company line is for the platform audience only.
export async function billedMicrosoftMonthly(db: Db, window: BilledWindow): Promise<MicrosoftMonthRow[]> {
  const rows = await db.execute<{
    month: string
    line: string | null
    credits: string | null
    complete: boolean | null
    units: string
  }>(sql`
    SELECT to_char(date_trunc('month', b.day), 'YYYY-MM') AS month,
           SUM(b.amount_usd) FILTER (WHERE b.cost_class = 'company-line')::text AS line,
           SUM(b.credits) FILTER (WHERE b.cost_class = 'company-line')::text AS credits,
           bool_and(b.complete) FILTER (WHERE b.cost_class = 'company-line') AS complete,
           COALESCE(SUM(b.amount_usd) FILTER (WHERE b.cost_class = 'indicative' AND b.cost_owning_unit_id IS NOT NULL), 0)::text AS units
      FROM billed_unit_daily b
     WHERE b.tool = ${M365_COPILOT_TOOL}
       AND b.day >= ${window.from}::date AND b.day < ${window.to}::date
       AND public.m365_usage_visible()
     GROUP BY 1 ORDER BY 1`)
  return [...rows].map((r) => {
    const incomplete = r.line === null || r.complete !== true
    const line = incomplete ? null : Number(r.line)
    const units = Number(r.units)
    const signed = line === null ? null : line - units
    return {
      month: r.month,
      lineUsd: line,
      lineCredits: r.credits === null ? null : Number(r.credits),
      unitsIndicativeUsd: units,
      signedUsd: signed,
      unallocatedUsd: signed === null ? null : Math.max(0, signed),
      incomplete,
    }
  })
}
