import type { ChargeDailyPoint, ChargeLanePoint, ChargebackLaneRow } from '#shared/reports/types'
import { VENDOR_LANES, VENDOR_LABELS } from '#shared/usage/vendor'
import { OPENAI_LANE } from '#shared/usage/openai-surface'
import { partialText, sumCharges, type ClientCharge } from './charge-text'
import { COPILOT_UNCLASSIFIED_LANE } from '#shared/usage/github-surface'
import {
  foldLaneSeries,
  foldLaneTotals,
  FOLDED_LANE_ID,
  FOLDED_LANE_LABEL,
  MAX_CHART_LANES,
} from './charts/fold-lanes'
import { buildWeeklyLanes, groupLaneDaysToWeeks, mondayOf, type BuiltWeeklyLanes } from './charts/weekly-lanes'

export interface LaneLegendEntry {
  lane: string
  label: string
}

export interface TrendPoint {
  x: string
  y: number | null
  text?: string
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

// why(provider): a bill holds more of OpenAI than Codex, so here its lane carries the provider's name.
const BILL_LANE_LABELS: Readonly<Record<string, string>> = { ...VENDOR_LABELS, [OPENAI_LANE]: 'OpenAI' }

function laneLabel(lane: string): string {
  return BILL_LANE_LABELS[lane] ?? lane
}

type Partials = ReadonlyMap<string, ReadonlyMap<string, ClientCharge>>

// why(invariant): the lane and day or week cells OpenAI priced only in part or not at all, so the chart leaves a gap and the tooltip says it.
function partialCells(points: readonly ChargeLanePoint[], bucket: (day: string) => string): Partials {
  const cells = new Map<string, Map<string, ChargeLanePoint[]>>()
  for (const p of points) {
    const lane = cells.get(p.lane) ?? new Map<string, ChargeLanePoint[]>()
    cells.set(p.lane, lane)
    lane.set(bucket(p.day), [...(lane.get(bucket(p.day)) ?? []), p])
  }
  const out = new Map<string, Map<string, ClientCharge>>()
  for (const [lane, byX] of cells)
    for (const [x, parts] of byX) {
      const c = sumCharges(parts.map((p) => ({ usd: p.chargeUsd, incomplete: p.chargeIncomplete })))
      if (c.incomplete) out.set(lane, (out.get(lane) ?? new Map<string, ClientCharge>()).set(x, c))
    }
  return out
}

function withGaps<P extends { x: string; y: number | null }>(
  key: string,
  data: readonly P[],
  partial: Partials,
  folded: ReadonlyArray<{ lane: string }>,
): (P & { text?: string })[] {
  const lanes = key === FOLDED_LANE_ID ? folded.map((f) => f.lane) : [key]
  return data.map((p) => {
    const gaps = lanes.flatMap((l) => partial.get(l)?.get(p.x) ?? [])
    if (gaps.length === 0) return p
    const y = p.y || null
    return { ...p, y, ...partialText(y, sumCharges(gaps).incomplete) }
  })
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
  const totalByDay = new Map(totalSeries.map((p) => [p.day, p.chargeUsd ?? 0]))

  const byLane = new Map<string, Map<string, number>>()
  for (const p of lanePoints) {
    let m = byLane.get(p.lane)
    if (!m) byLane.set(p.lane, (m = new Map()))
    m.set(p.day, (m.get(p.day) ?? 0) + (p.chargeUsd ?? 0))
  }
  const partial = partialCells(lanePoints, (d) => d)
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
    data: withGaps(s.lane, s.data, partial, folded.folded),
  }))

  let forecastFrom: string | undefined
  const totalTail: TrendPoint[] = []
  // why(invariant): a month with a day nobody knows the amount of has no run rate to draw.
  const monthKnown = !totalSeries.some((p) => month && p.day.startsWith(`${month}-`) && (p.chargeUsd === null || p.chargeIncomplete))
  if (month && monthKnown) {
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
  const built = buildWeeklyLanes(groupLaneDaysToWeeks(lanePoints), { from, to, today })
  const partial = partialCells(lanePoints, mondayOf)
  const partialWeeks = new Set([...partial.values()].flatMap((m) => [...m.keys()]))
  const compared = built.weeks.filter((w) => w !== built.inProgressWeek).slice(-8)
  return {
    ...built,
    series: built.series.map((s) => ({
      ...s,
      name: s.key === FOLDED_LANE_ID ? s.name : laneLabel(s.key),
      data: withGaps(s.key, s.data, partial, built.folded),
    })),
    // why(invariant): no share of a week, and no change between months, is worked from a total that is only a floor.
    shareSeries: built.shareSeries.map((s) => ({
      ...s,
      name: s.key === FOLDED_LANE_ID ? s.name : laneLabel(s.key),
      data: s.data.map((p) => (partialWeeks.has(p.x) ? { x: p.x, y: null } : p)),
    })),
    delta: compared.some((w) => partialWeeks.has(w)) ? null : built.delta,
  }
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
    .reduce((a, r) => a + (r.chargeUsd ?? 0), 0)
  const chargeable = rows.filter((r) => r.lane !== COPILOT_UNCLASSIFIED_LANE && (r.chargeUsd ?? 0) !== 0)
  const folded = foldLaneTotals(
    chargeable.map((r) => ({ lane: r.lane, label: laneLabel(r.lane), value: r.chargeUsd ?? 0 })),
    { max: MAX_CHART_LANES },
  )
  return {
    slices: folded.totals,
    chargeableUsd: chargeable.reduce((a, r) => a + (r.chargeUsd ?? 0), 0),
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
