import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { csvEscape, csvMetaLine } from '../utils/csv-escape'
import { couRowsFromCharges, type FinanceChargeRow, type FinanceCouRow } from './finance'
import { chargeCsv, UNKNOWN_CHARGE } from '../usage/spend/charge'
import type { ChargeGap } from '../../shared/usage/charge-gap'
import { billLandedSinceRecord } from '../governance/reporting-snapshot'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface FinanceLaneChange {
  lane: string
  label: string
  // why(invariant): null is an amount with no price on that side, so there is no difference to give.
  thenUsd: number | null
  nowUsd: number | null
  diffUsd: number | null
}

export interface FinanceUnitChange {
  couId: string | null
  code: string | null
  displayName: string
  regionCode: string | null
  // why(invariant): null is an amount with no price on that side, so there is no difference to give.
  thenUsd: number | null
  nowUsd: number | null
  diffUsd: number | null
  // why(invariant): the record or the month now holds an amount OpenAI gave no price for, so a side is only its priced part.
  chargeIncomplete?: ChargeGap
  lanes: FinanceLaneChange[]
}

export interface FinanceChangedSinceRecorded {
  recordedAt: string
  lastLandedAt: string | null
  units: FinanceUnitChange[]
  totalDiffUsd: number | null
}

// why(invariant): the record stores six decimals and Finance shows cents, so "moved" is judged in whole cents; a shift below half a cent is not visible anywhere finance reads.
function cents(usd: number): number {
  return Math.round(Math.round(usd * 1_000_000) / 10_000)
}

const asUsd = (c: number): number => c / 100

type Side = { usd: number | null } | undefined

function change(then: Side, now: Side): Pick<FinanceLaneChange, 'thenUsd' | 'nowUsd' | 'diffUsd'> | null {
  const of = (s: Side): number | null => (s === undefined ? 0 : s.usd === null ? null : cents(s.usd))
  const [t, n] = [of(then), of(now)]
  if (t === n) return null
  return {
    thenUsd: t === null ? null : asUsd(t),
    nowUsd: n === null ? null : asUsd(n),
    diffUsd: t === null || n === null ? null : asUsd(n - t),
  }
}

function gapOf(...sides: (FinanceCouRow | undefined)[]): { chargeIncomplete?: ChargeGap } {
  if (!sides.some((s) => s?.openaiComplete === false)) return {}
  return { chargeIncomplete: sides.some((s) => s?.openaiMayFall) ? 'may-fall' : true }
}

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
      const moved = change(t, n)
      if (moved) lanes.push({ lane, label: (n ?? t)!.label, ...moved })
    }
    const sideOf = (r: FinanceCouRow | undefined): Side => r && { usd: r.chargeableUsd }
    const total = change(sideOf(then), sideOf(now))
    if (lanes.length === 0 && !total) continue
    const same = then?.chargeableUsd == null ? null : asUsd(cents(then.chargeableUsd))
    out.push({
      couId: ref.couId,
      code: ref.code,
      displayName: ref.displayName,
      regionCode: ref.regionCode,
      ...(total ?? { thenUsd: same, nowUsd: same, diffUsd: same === null ? null : 0 }),
      ...gapOf(then, now),
      lanes,
    })
  }
  return out.sort(
    (a, b) => Math.abs(b.diffUsd ?? 0) - Math.abs(a.diffUsd ?? 0) || a.displayName.localeCompare(b.displayName),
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
           s.tool AS tool, s.charge_usd::text AS charge, s.complete, s.unpriced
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
    totalDiffUsd: units.some((u) => u.diffUsd === null) ? null : asUsd(units.reduce((a, u) => a + Math.round((u.diffUsd ?? 0) * 100), 0)),
  }
}

const CHANGED_HEADER = 'business_unit,region,lane,recorded_usd,now_usd,change_usd'

function gapLines(units: readonly FinanceUnitChange[]): string[] {
  const named = (gap: ChargeGap): string => units.filter((u) => u.chargeIncomplete === gap).map((u) => u.displayName).join(', ')
  const [floors, open] = [named(true), named('may-fall')]
  return [
    ...(floors ? [csvMetaLine(`# OpenAI gave no price for part of the charge of ${floors}: amounts are at least what is shown, and ${UNKNOWN_CHARGE} has no price at all`)] : []),
    ...(open ? [csvMetaLine(`# ${open} is incomplete: it is what is left after people OpenAI gave no price for, so it can go up or down`)] : []),
  ]
}

export function changedSinceRecordedCsv(changed: FinanceChangedSinceRecorded | null, month: string): string {
  if (!changed) {
    return [csvMetaLine(`# tokenscope finance changed since recorded · month=${month} · nothing has moved since the month was recorded, or it was recorded without per-unit figures`), CHANGED_HEADER].join('\n') + '\n'
  }
  const lines: string[] = [
    csvMetaLine(`# tokenscope finance changed since recorded · month=${month} · recorded_at=${changed.recordedAt} · latest_data_received_at=${changed.lastLandedAt ?? 'n/a'} · total_change=${chargeCsv(changed.totalDiffUsd)}`),
    ...gapLines(changed.units),
    CHANGED_HEADER,
  ]
  for (const u of changed.units) {
    const region = u.regionCode ?? ''
    lines.push([csvEscape(u.displayName), csvEscape(region), 'chargeable', chargeCsv(u.thenUsd), chargeCsv(u.nowUsd), chargeCsv(u.diffUsd)].join(','))
    for (const l of u.lanes) {
      lines.push([csvEscape(u.displayName), csvEscape(region), csvEscape(l.lane), chargeCsv(l.thenUsd), chargeCsv(l.nowUsd), chargeCsv(l.diffUsd)].join(','))
    }
  }
  return lines.join('\n') + '\n'
}
