import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { csvEscape, csvMetaLine } from '../utils/csv-escape'
import { couRowsFromCharges, type FinanceChargeRow, type FinanceCouRow } from './finance'
import { billLandedSinceRecord } from '../governance/reporting-snapshot'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface FinanceLaneChange {
  lane: string
  label: string
  thenUsd: number
  nowUsd: number
  diffUsd: number
}

export interface FinanceUnitChange {
  couId: string | null
  code: string | null
  displayName: string
  regionCode: string | null
  thenUsd: number
  nowUsd: number
  diffUsd: number
  lanes: FinanceLaneChange[]
}

export interface FinanceChangedSinceRecorded {
  recordedAt: string
  lastLandedAt: string | null
  units: FinanceUnitChange[]
  totalDiffUsd: number
}

// why(invariant): the record stores six decimals and Finance shows cents, so "moved" is judged in whole cents; a shift below half a cent is not visible anywhere finance reads.
function cents(usd: number): number {
  return Math.round(Math.round(usd * 1_000_000) / 10_000)
}

const asUsd = (c: number): number => c / 100

export function diffRecordedMonth(
  recorded: FinanceCouRow[],
  current: FinanceCouRow[],
): FinanceUnitChange[] {
  const keyOf = (r: FinanceCouRow): string => r.couId ?? ''
  const thenBy = new Map(recorded.map((r) => [keyOf(r), r]))
  const nowBy = new Map(current.map((r) => [keyOf(r), r]))
  const out: FinanceUnitChange[] = []
  for (const key of new Set([...thenBy.keys(), ...nowBy.keys()])) {
    const then = thenBy.get(key)
    const now = nowBy.get(key)
    const ref = (now ?? then)!
    const laneIds = new Set([...(then?.lanes ?? []).map((l) => l.lane), ...(now?.lanes ?? []).map((l) => l.lane)])
    const lanes: FinanceLaneChange[] = []
    for (const lane of laneIds) {
      const t = then?.lanes.find((l) => l.lane === lane)
      const n = now?.lanes.find((l) => l.lane === lane)
      const tc = cents(t?.usd ?? 0)
      const nc = cents(n?.usd ?? 0)
      if (tc === nc) continue
      lanes.push({
        lane,
        label: (n ?? t)!.label,
        thenUsd: asUsd(tc),
        nowUsd: asUsd(nc),
        diffUsd: asUsd(nc - tc),
      })
    }
    const tc = cents(then?.chargeableUsd ?? 0)
    const nc = cents(now?.chargeableUsd ?? 0)
    if (lanes.length === 0 && tc === nc) continue
    out.push({
      couId: ref.couId,
      code: ref.code,
      displayName: ref.displayName,
      regionCode: ref.regionCode,
      thenUsd: asUsd(tc),
      nowUsd: asUsd(nc),
      diffUsd: asUsd(nc - tc),
      lanes,
    })
  }
  return out.sort(
    (a, b) => Math.abs(b.diffUsd) - Math.abs(a.diffUsd) || a.displayName.localeCompare(b.displayName),
  )
}

export async function fetchFinanceChangedSinceRecorded(
  tx: Tx,
  month: string,
  current: FinanceCouRow[],
  opts: { copilotChargeback: boolean; region?: string | null },
): Promise<FinanceChangedSinceRecorded | null> {
  const monthStart = `${month}-01`
  const [head] = [
    ...(await tx.execute<{ recorded_at: string; units_recorded: boolean }>(sql`
      SELECT to_char(closed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS recorded_at, units_recorded
        FROM reporting_snapshot WHERE period_month = ${monthStart}::date AND closed_at IS NOT NULL`)),
  ]
  if (!head || !head.units_recorded) return null

  const region = opts.region ?? null
  const stored = await tx.execute<FinanceChargeRow>(sql`
    SELECT s.cost_owning_unit_id::text AS cou_id, ou.code, ou.display_name, r.code AS region_code,
           s.tool AS tool, s.charge_usd::text AS charge
      FROM reporting_snapshot_charge s
      LEFT JOIN org_unit ou ON ou.id = s.cost_owning_unit_id
      LEFT JOIN region r ON r.id = s.region_id
     WHERE s.period_month = ${monthStart}::date
       AND (${region}::uuid IS NULL OR s.region_id = ${region}::uuid)`)
  const units = diffRecordedMonth(couRowsFromCharges([...stored], opts.copilotChargeback), current)
  if (units.length === 0) return null

  // why(perf): read only when something moved.
  const lastLandedAt = await billLandedSinceRecord(tx, monthStart)
  return {
    recordedAt: head.recorded_at,
    lastLandedAt,
    units,
    totalDiffUsd: asUsd(units.reduce((a, u) => a + Math.round(u.diffUsd * 100), 0)),
  }
}

function usd(n: number): string {
  return n.toFixed(2)
}

const CHANGED_HEADER = 'business_unit,region,lane,recorded_usd,now_usd,change_usd'

export function changedSinceRecordedCsv(changed: FinanceChangedSinceRecorded | null, month: string): string {
  if (!changed) {
    return [csvMetaLine(`# tokenscope finance changed since recorded · month=${month} · nothing has moved since the month was recorded, or it was recorded without per-unit figures`), CHANGED_HEADER].join('\n') + '\n'
  }
  const lines: string[] = [
    csvMetaLine(`# tokenscope finance changed since recorded · month=${month} · recorded_at=${changed.recordedAt} · latest_data_received_at=${changed.lastLandedAt ?? 'n/a'} · total_change=${usd(changed.totalDiffUsd)}`),
    CHANGED_HEADER,
  ]
  for (const u of changed.units) {
    const region = u.regionCode ?? ''
    lines.push([csvEscape(u.displayName), csvEscape(region), 'chargeable', usd(u.thenUsd), usd(u.nowUsd), usd(u.diffUsd)].join(','))
    for (const l of u.lanes) {
      lines.push([csvEscape(u.displayName), csvEscape(region), csvEscape(l.lane), usd(l.thenUsd), usd(l.nowUsd), usd(l.diffUsd)].join(','))
    }
  }
  return lines.join('\n') + '\n'
}
