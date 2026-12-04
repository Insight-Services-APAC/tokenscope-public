import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { VENDOR_LANES, chargeToVendor, type Vendor } from '../../../shared/usage/vendor'
import type { ChargeDailyPoint, ChargeLanePoint, ChargebackLaneRow } from '../../../shared/reports/types'
import type { ServerClock } from '../../../shared/reports/clock'
import { isMonthAlignedWindow, type UsageWindow } from '../params'
import { scopeSql, type FinanceScope } from './scope'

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
  const settledThrough = clock.settledThrough
  const rows = await tx.execute<{ day: string; charge: string }>(sql`
    WITH agg AS (
      SELECT period_date AS day, SUM(bill_usd) AS charge
      FROM v_finance_bill_chargeback
      WHERE ${scopeSql(scope)}
        AND period_date >= ${startDate}::date AND period_date < ${endDate}::date
      GROUP BY period_date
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
    SELECT to_char(d.day, 'YYYY-MM-DD') AS day, COALESCE(a.charge, 0)::text AS charge
    FROM days d LEFT JOIN agg a ON a.day = d.day
    ORDER BY d.day`)
  return [...rows].map((r) => ({ day: r.day, chargeUsd: Number(r.charge) }))
}

export async function fetchChargebackLaneTrend(
  tx: Tx,
  scope: FinanceScope,
  window: UsageWindow,
): Promise<ChargeLanePoint[]> {
  const startDate = window.startIso.slice(0, 10)
  const endDate = window.endIso.slice(0, 10)
  const rows = await tx.execute<{ day: string; tool: string | null; charge: string }>(sql`
    SELECT to_char(period_date, 'YYYY-MM-DD') AS day, tool, SUM(bill_usd)::text AS charge
    FROM v_finance_bill_chargeback
    WHERE ${scopeSql(scope)}
      AND period_date >= ${startDate}::date AND period_date < ${endDate}::date
    GROUP BY period_date, tool
    ORDER BY 1`)
  const byDayLane = new Map<string, number>()
  for (const r of rows) {
    const k = `${r.day}${DAY_LANE_SEP}${chargeToVendor(r.tool)}`
    byDayLane.set(k, (byDayLane.get(k) ?? 0) + Number(r.charge))
  }
  return [...byDayLane.entries()]
    .map(([k, chargeUsd]) => {
      const [day, lane] = k.split(DAY_LANE_SEP) as [string, string]
      return { day, lane, chargeUsd }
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
  const byLane = new Map<Vendor, number>()

  const anthropicRows = await tx.execute<{ tool: string | null; charge: string }>(sql`
    SELECT tool, SUM(bill_usd)::text AS charge
    FROM v_finance_bill_chargeback
    WHERE ${scopeSql(scope)}
      AND period_date >= ${startDate}::date AND period_date < ${endDate}::date
    GROUP BY tool`)
  for (const r of anthropicRows) {
    const lane = chargeToVendor(r.tool)
    byLane.set(lane, (byLane.get(lane) ?? 0) + Number(r.charge))
  }

  if (opts.copilotChargeback && isMonthAlignedWindow(window)) {
    const poolRows = await tx.execute<{ tool: string | null; charge: string }>(sql`
      SELECT tool, SUM(charge_usd)::text AS charge
      FROM v_finance_copilot_pool_chargeback
      WHERE ${scopeSql(scope)}
        AND period_month >= ${startDate}::date AND period_month < ${endDate}::date
      GROUP BY tool`)
    for (const r of poolRows) {
      const lane = chargeToVendor(r.tool)
      byLane.set(lane, (byLane.get(lane) ?? 0) + Number(r.charge))
    }
  }

  return [...byLane.entries()]
    .sort(([a], [b]) => (LANE_ORDER.get(a) ?? 99) - (LANE_ORDER.get(b) ?? 99))
    .map(([lane, chargeUsd]) => ({ lane, chargeUsd }))
}
