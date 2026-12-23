import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'

type Db = PostgresJsDatabase<Record<string, unknown>>

export interface M365Price {
  id: string
  kind: 'credit' | 'seat'
  effectiveMonth: string
  fundingClass: string | null
  usdPerUnit: number
  setAt: string
  setBy: string | null
}

export interface LivePriceRow extends Record<string, unknown> {
  id: string
  kind: 'credit' | 'seat'
  effective_month: string
  funding_class: string | null
  usd_per_unit: string
  set_at: string
  set_by: string | null
}

export const LIVE_PRICES = sql`
      SELECT p.id::text AS id, p.kind, to_char(p.effective_month, 'YYYY-MM') AS effective_month, p.funding_class,
             p.usd_per_unit::text AS usd_per_unit, to_char(p.set_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS set_at, t.display_name AS set_by
        FROM m365_price p LEFT JOIN teammate t ON t.id = p.set_by
       WHERE p.retired_at IS NULL
       ORDER BY p.kind, p.effective_month DESC, p.funding_class NULLS LAST`

export const toLivePrice = (r: LivePriceRow): M365Price => ({
  id: r.id,
  kind: r.kind,
  effectiveMonth: r.effective_month,
  fundingClass: r.funding_class,
  usdPerUnit: Number(r.usd_per_unit),
  setAt: r.set_at,
  setBy: r.set_by,
})

export async function livePrices(db: Db): Promise<M365Price[]> {
  return [...(await db.execute<LivePriceRow>(LIVE_PRICES))].map(toLivePrice)
}

export function priceFor(prices: readonly M365Price[], kind: 'credit' | 'seat', month: string, fundingClass: string | null = null): M365Price | null {
  const pick = (cls: string | null) =>
    prices
      .filter((p) => p.kind === kind && p.fundingClass === cls && p.effectiveMonth <= month)
      .sort((a, b) => (a.effectiveMonth < b.effectiveMonth ? 1 : -1))[0] ?? null
  return (fundingClass !== null ? pick(fundingClass) : null) ?? pick(null)
}
