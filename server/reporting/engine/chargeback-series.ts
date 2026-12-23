import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { VENDOR_LANES, chargeToVendor, type Vendor } from '../../../shared/usage/vendor'
import type { ChargeDailyPoint, ChargeLanePoint, ChargebackLaneRow } from '../../../shared/reports/types'
import type { ServerClock } from '../../../shared/reports/clock'
import { isMonthAlignedWindow, type UsageWindow } from '../params'
import { scopeSql, type FinanceScope } from './scope'
import { billRowsSql, NOT_POOLED, type BillDim } from '../../usage/spend/billed'
import { addCharges, chargeOf, incompleteFlag, knownCharge, type Charge } from '../../usage/spend/charge'

type Tx = PostgresJsDatabase<Record<string, unknown>>

const LANE_ORDER = new Map<string, number>(VENDOR_LANES.map((l, i) => [l, i]))

const DAY_LANE_SEP = '\u0000'

export async function fetchChargebackTrend(
  tx: Tx,
  scope: FinanceScope,
  window: UsageWindow,
  clock: ServerClock,
): Promise<ChargeDailyPoint[]> {
  const startDate = window.startIso.slice(0, 10)
  const endDate = window.endIso.slice(0, 10)
  const personCharges = (groupBy: BillDim[]) =>
    billRowsSql({ basis: 'charged', held: NOT_POOLED, window: { from: startDate, to: endDate }, scope: { where: scopeSql(scope) }, groupBy })
  const settledThrough = clock.settledThrough
  const rows = await tx.execute<{ day: string; charge: string | null; priced: boolean | null; unpriced: string | null }>(sql`
    WITH agg AS (
      SELECT b.day, b.usd AS charge, b.priced, b.unpriced
      FROM (${personCharges(['day'])}) b
    ),
    frontier AS (
      SELECT LEAST(
               ${endDate}::date - 1,
               GREATEST(${settledThrough}::date, (SELECT MAX(day) FROM agg))
             ) AS last_day
    ),
    days AS (
      SELECT g.day_ts::date AS day
      FROM frontier f,
           generate_series(
             ${startDate}::timestamp,
             f.last_day::timestamp,
             INTERVAL '1 day'
           ) AS g(day_ts)
    )
    SELECT to_char(d.day, 'YYYY-MM-DD') AS day, a.charge::text AS charge, a.priced, a.unpriced
    FROM days d LEFT JOIN agg a ON a.day = d.day
    ORDER BY d.day`)
  return [...rows].map((r) => {
    const c = chargeOf(r.charge, r.priced, r.unpriced)
    return { day: r.day, chargeUsd: c.usd, ...incompleteFlag(c) }
  })
}

export async function fetchChargebackLaneTrend(
  tx: Tx,
  scope: FinanceScope,
  window: UsageWindow,
): Promise<ChargeLanePoint[]> {
  const startDate = window.startIso.slice(0, 10)
  const endDate = window.endIso.slice(0, 10)
  const personCharges = (groupBy: BillDim[]) =>
    billRowsSql({ basis: 'charged', held: NOT_POOLED, window: { from: startDate, to: endDate }, scope: { where: scopeSql(scope) }, groupBy })
  const rows = await tx.execute<{ day: string; tool: string | null; charge: string | null; priced: boolean; unpriced: string }>(sql`
    SELECT to_char(b.day, 'YYYY-MM-DD') AS day, b.product AS tool, b.usd::text AS charge, b.priced, b.unpriced
    FROM (${personCharges(['day', 'product'])}) b
    ORDER BY 1, 2`)
  const byDayLane = new Map<string, Charge>()
  for (const r of rows) {
    const k = `${r.day}${DAY_LANE_SEP}${chargeToVendor(r.tool)}`
    byDayLane.set(k, addCharges(byDayLane.get(k), chargeOf(r.charge, r.priced, r.unpriced)))
  }
  return [...byDayLane.entries()]
    .map(([k, c]) => {
      const [day, lane] = k.split(DAY_LANE_SEP) as [string, string]
      return { day, lane, chargeUsd: c.usd, ...incompleteFlag(c) }
    })
    .sort(
      (a, b) =>
        (a.day < b.day ? -1 : a.day > b.day ? 1 : 0) ||
        (LANE_ORDER.get(a.lane) ?? 99) - (LANE_ORDER.get(b.lane) ?? 99),
    )
}

// why(provider): Copilot bills pooled per month, so it joins only over a month-aligned window once chargeback is validated, the same gate as the KPI.
export async function fetchChargebackLanes(
  tx: Tx,
  scope: FinanceScope,
  window: UsageWindow,
  opts: { copilotChargeback: boolean },
): Promise<ChargebackLaneRow[]> {
  const startDate = window.startIso.slice(0, 10)
  const endDate = window.endIso.slice(0, 10)
  const personCharges = (groupBy: BillDim[]) =>
    billRowsSql({ basis: 'charged', held: NOT_POOLED, window: { from: startDate, to: endDate }, scope: { where: scopeSql(scope) }, groupBy })
  const byLane = new Map<Vendor, Charge>()

  const anthropicRows = await tx.execute<{ tool: string | null; charge: string | null; priced: boolean; unpriced: string }>(sql`
    SELECT b.product AS tool, b.usd::text AS charge, b.priced, b.unpriced
    FROM (${personCharges(['product'])}) b`)
  for (const r of anthropicRows) {
    const lane = chargeToVendor(r.tool)
    byLane.set(lane, addCharges(byLane.get(lane), chargeOf(r.charge, r.priced, r.unpriced)))
  }

  if (opts.copilotChargeback && isMonthAlignedWindow(window)) {
    const poolRows = await tx.execute<{ tool: string | null; charge: string }>(sql`
      SELECT b.product AS tool, b.usd::text AS charge
      FROM (${billRowsSql({ basis: 'charged', held: 'pool', window: { from: startDate, to: endDate }, scope: { where: scopeSql(scope) }, groupBy: ['product'] })}) b`)
    for (const r of poolRows) {
      const lane = chargeToVendor(r.tool)
      byLane.set(lane, addCharges(byLane.get(lane), knownCharge(Number(r.charge))))
    }
  }

  return [...byLane.entries()]
    .sort(([a], [b]) => (LANE_ORDER.get(a) ?? 99) - (LANE_ORDER.get(b) ?? 99))
    .map(([lane, c]) => ({ lane, chargeUsd: c.usd, ...incompleteFlag(c) }))
}
