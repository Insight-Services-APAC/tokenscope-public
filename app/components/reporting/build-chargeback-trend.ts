import type { ChargeDailyPoint, ChargeLanePoint, ChargebackLaneRow } from '#shared/reports/types'
import { VENDOR_LANES, VENDOR_LABELS } from '#shared/usage/vendor'
import { COPILOT_UNCLASSIFIED_LANE } from '#shared/usage/github-surface'
import {
  foldLaneSeries,
  foldLaneTotals,
  FOLDED_LANE_ID,
  FOLDED_LANE_LABEL,
  MAX_CHART_LANES,
} from './charts/fold-lanes'
import { buildWeeklyLanes, groupLaneDaysToWeeks, type BuiltWeeklyLanes } from './charts/weekly-lanes'

export interface LaneLegendEntry {
  lane: string
  label: string
}

export interface TrendPoint {
  x: string
  y: number
}
export interface TrendSeries {
  name: string
  key: string
  data: TrendPoint[]
}

export interface BuiltChargebackTrend {
  series: TrendSeries[]
  totalTail: TrendPoint[]
  forecastFrom?: string
  laneIds: string[]
  folded: Array<{ lane: string; label: string; total: number }>
}

function laneLabel(lane: string): string {
  return (VENDOR_LABELS as Readonly<Record<string, string>>)[lane] ?? lane
}

function dayKey(month: string, dom: number): string {
  return `${month}-${String(dom).padStart(2, '0')}`
}

function daysInMonth(month: string): number {
  const y = Number(month.slice(0, 4))
  const m = Number(month.slice(5, 7))
  return new Date(Date.UTC(y, m, 0)).getUTCDate()
}

export function buildChargebackLaneTrend(
  lanePoints: ChargeLanePoint[],
  totalSeries: ChargeDailyPoint[],
  month: string | null,
): BuiltChargebackTrend {
  const days = totalSeries.map((p) => p.day)
  const totalByDay = new Map(totalSeries.map((p) => [p.day, p.chargeUsd]))

  const byLane = new Map<string, Map<string, number>>()
  for (const p of lanePoints) {
    let m = byLane.get(p.lane)
    if (!m) byLane.set(p.lane, (m = new Map()))
    m.set(p.day, (m.get(p.day) ?? 0) + p.chargeUsd)
  }
  const order = new Map<string, number>(VENDOR_LANES.map((l, i) => [l, i]))
  const lanes = [...byLane.keys()].sort((a, b) => (order.get(a) ?? 99) - (order.get(b) ?? 99))

  const folded = foldLaneSeries(
    lanes.map((lane) => ({
      lane,
      label: laneLabel(lane),
      data: days.map((x) => ({ x, y: byLane.get(lane)?.get(x) ?? 0 })),
    })),
    { max: MAX_CHART_LANES },
  )
  const series: TrendSeries[] = folded.series.map((s) => ({
    name: s.label,
    key: s.lane,
    data: s.data,
  }))

  let forecastFrom: string | undefined
  const totalTail: TrendPoint[] = []
  if (month) {
    const monthDays = days.filter((d) => d.startsWith(`${month}-`))
    const charged = monthDays.filter((d) => (totalByDay.get(d) ?? 0) > 0)
    const asOfDay = charged.at(-1)
    if (asOfDay) {
      const asOfDom = Number(asOfDay.slice(8, 10))
      const dim = daysInMonth(month)
      if (Number.isFinite(asOfDom) && asOfDom > 0 && asOfDom < dim) {
        let mtd = 0
        for (const d of monthDays) if (d <= asOfDay) mtd += totalByDay.get(d) ?? 0
        const avgDaily = mtd / asOfDom
        totalTail.push({ x: asOfDay, y: totalByDay.get(asOfDay) ?? 0 })
        for (let d = asOfDom + 1; d <= dim; d++) totalTail.push({ x: dayKey(month, d), y: avgDaily })
        forecastFrom = totalTail[1]?.x
      }
    }
  }

  return {
    series,
    totalTail,
    forecastFrom,
    laneIds: series.map((s) => s.key),
    folded: folded.folded,
  }
}

export function buildChargebackLaneTrendWeekly(
  lanePoints: ChargeLanePoint[],
  totalSeries: ChargeDailyPoint[],
  today: string,
): BuiltWeeklyLanes {
  const from = totalSeries[0]?.day
  const to = totalSeries.at(-1)?.day
  if (!from || !to) {
    return buildWeeklyLanes([], { from: today, to: today, today })
  }
  return buildWeeklyLanes(groupLaneDaysToWeeks(lanePoints), { from, to, today })
}

export interface BuiltChargebackDonut {
  slices: Array<{ lane: string; label: string; value: number }>
  chargeableUsd: number
  unclassifiedUsd: number
  laneIds: string[]
  folded: Array<{ lane: string; label: string; total: number }>
}

export function buildChargebackDonut(rows: ChargebackLaneRow[]): BuiltChargebackDonut {
  const unclassifiedUsd = rows
    .filter((r) => r.lane === COPILOT_UNCLASSIFIED_LANE)
    .reduce((a, r) => a + r.chargeUsd, 0)
  const chargeable = rows.filter((r) => r.lane !== COPILOT_UNCLASSIFIED_LANE && r.chargeUsd !== 0)
  const folded = foldLaneTotals(
    chargeable.map((r) => ({ lane: r.lane, label: laneLabel(r.lane), value: r.chargeUsd })),
    { max: MAX_CHART_LANES },
  )
  return {
    slices: folded.totals,
    chargeableUsd: chargeable.reduce((a, r) => a + r.chargeUsd, 0),
    unclassifiedUsd,
    laneIds: folded.totals.map((t) => t.lane),
    folded: folded.folded,
  }
}

export function chargebackLegendLanes(laneIdSets: ReadonlyArray<readonly string[]>): LaneLegendEntry[] {
  const union = new Set<string>()
  for (const set of laneIdSets) for (const lane of set) union.add(lane)
  const hasRemainder = union.delete(FOLDED_LANE_ID)
  const order = new Map<string, number>(VENDOR_LANES.map((l, i) => [l, i]))
  const entries: LaneLegendEntry[] = [...union]
    .sort((a, b) => (order.get(a) ?? 99) - (order.get(b) ?? 99))
    .map((lane) => ({ lane, label: laneLabel(lane) }))
  if (hasRemainder) entries.push({ lane: FOLDED_LANE_ID, label: FOLDED_LANE_LABEL })
  return entries
}
