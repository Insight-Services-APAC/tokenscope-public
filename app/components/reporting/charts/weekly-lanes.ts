import { VENDOR_LANES, VENDOR_LABELS, toolToVendor } from '#shared/usage/vendor'
import { CLAUDE_CODE_TOOL } from '#shared/usage/surface'
import { utcWeekStart } from '#shared/reports/clock'
import { allocateCents } from '#shared/usage/allocate-cents'
import { foldLaneTotals, FOLDED_LANE_ID, FOLDED_LANE_LABEL, MAX_CHART_LANES } from './fold-lanes'

export interface WeeklyLaneCell {
  weekStart: string
  lane: string
  usd: number
}

// why(invariant): y is null for a week nobody knows the amount of, drawn as a gap; text says it, or "at least", in the tooltip.
export interface WeeklyLanePoint {
  x: string
  y: number | null
  text?: string
}

export interface WeeklyLaneSeries {
  name: string
  key: string
  data: WeeklyLanePoint[]
}

export interface CompositionDelta {
  nonCodeAvgWeekUsd: number
  nonCodePriorAvgWeekUsd: number
  nonCodeMomPct: number | null
  nonCodeSharePct: number
  nonCodeShareDeltaPts: number | null
}

export interface BuiltWeeklyLanes {
  weeks: string[]
  inProgressWeek: string | null
  series: WeeklyLaneSeries[]
  shareSeries: WeeklyLaneSeries[]
  laneIds: string[]
  folded: Array<{ lane: string; label: string; total: number }>
  remainderByWeek: Record<string, Array<{ lane: string; label: string; usd: number }>>
  totalUsd: number
  delta: CompositionDelta | null
}

const CODE_LANE = toolToVendor(CLAUDE_CODE_TOOL)

const LANE_ORDER = new Map<string, number>(VENDOR_LANES.map((l, i) => [l, i]))

function laneLabel(lane: string): string {
  return (VENDOR_LABELS as Readonly<Record<string, string>>)[lane] ?? lane
}

const DAY_MS = 86_400_000

export function mondayOf(day: string): string {
  return utcWeekStart(day)
}

function weekAxis(from: string, to: string, opts?: { today?: string; lastCellWeek?: string }): string[] {
  const at = (d: string) => Date.parse(`${mondayOf(d)}T00:00:00.000Z`)
  const start = at(from)
  let last = at(to)
  if (opts?.today) {
    const frontier = Math.max(at(opts.today), opts.lastCellWeek ? at(opts.lastCellWeek) : -Infinity)
    last = Math.min(last, frontier)
  }
  const weeks: string[] = []
  for (let t = start; t <= last; t += 7 * DAY_MS) {
    weeks.push(new Date(t).toISOString().slice(0, 10))
  }
  return weeks
}

export function groupLaneDaysToWeeks(
  points: ReadonlyArray<{ day: string; lane: string; chargeUsd: number | null }>,
): WeeklyLaneCell[] {
  const byWeekLane = new Map<string, number>()
  for (const p of points) {
    const k = `${mondayOf(p.day)} ${p.lane}`
    byWeekLane.set(k, (byWeekLane.get(k) ?? 0) + (p.chargeUsd ?? 0))
  }
  return [...byWeekLane.entries()]
    .map(([k, usd]) => {
      const [weekStart, lane] = k.split(' ') as [string, string]
      return { weekStart, lane, usd }
    })
    .sort(
      (a, b) =>
        (a.weekStart < b.weekStart ? -1 : a.weekStart > b.weekStart ? 1 : 0) ||
        (LANE_ORDER.get(a.lane) ?? 99) - (LANE_ORDER.get(b.lane) ?? 99),
    )
}

export function computeCompositionDelta(
  cells: readonly WeeklyLaneCell[],
  completeWeeks: readonly string[],
  opts: { codeLane?: string } = {},
): CompositionDelta | null {
  if (completeWeeks.length < 8) return null
  const codeLane = opts.codeLane ?? CODE_LANE
  const last4 = new Set(completeWeeks.slice(-4))
  const prior4 = new Set(completeWeeks.slice(-8, -4))
  let last4Total = 0
  let last4NonCode = 0
  let prior4Total = 0
  let prior4NonCode = 0
  for (const c of cells) {
    if (last4.has(c.weekStart)) {
      last4Total += c.usd
      if (c.lane !== codeLane) last4NonCode += c.usd
    } else if (prior4.has(c.weekStart)) {
      prior4Total += c.usd
      if (c.lane !== codeLane) prior4NonCode += c.usd
    }
  }
  if (last4Total <= 0) return null
  const share = last4NonCode / last4Total
  const priorShare = prior4Total > 0 ? prior4NonCode / prior4Total : null
  return {
    nonCodeAvgWeekUsd: last4NonCode / 4,
    nonCodePriorAvgWeekUsd: prior4NonCode / 4,
    nonCodeMomPct: prior4NonCode > 0 ? (last4NonCode - prior4NonCode) / prior4NonCode : null,
    nonCodeSharePct: share,
    nonCodeShareDeltaPts: priorShare == null ? null : share - priorShare,
  }
}

export function buildWeeklyLanes(
  cells: readonly WeeklyLaneCell[],
  opts: { from: string; to: string; today: string; remainderLabel?: string },
): BuiltWeeklyLanes {
  const lastCellWeek = cells.reduce<string | undefined>(
    (max, c) => (max === undefined || c.weekStart > max ? c.weekStart : max),
    undefined,
  )
  const weeks =
    opts.from && opts.to
      ? weekAxis(opts.from, opts.to, { today: opts.today, lastCellWeek })
      : []
  const currentWeek = mondayOf(opts.today)
  const inProgressWeek = weeks.includes(currentWeek) ? currentWeek : null
  const completeWeeks = weeks.filter((w) => w !== inProgressWeek)
  const completeSet = new Set(completeWeeks)

  const weekSet = new Set(weeks)
  const byLane = new Map<string, Map<string, number>>()
  let totalUsd = 0
  for (const c of cells) {
    if (!weekSet.has(c.weekStart)) continue
    let m = byLane.get(c.lane)
    if (!m) byLane.set(c.lane, (m = new Map()))
    m.set(c.weekStart, (m.get(c.weekStart) ?? 0) + c.usd)
    totalUsd += c.usd
  }
  const lanes = [...byLane.keys()].sort(
    (a, b) => (LANE_ORDER.get(a) ?? 99) - (LANE_ORDER.get(b) ?? 99),
  )

  const completeTotal = (lane: string): number => {
    let t = 0
    for (const [w, v] of byLane.get(lane) ?? []) if (completeSet.has(w)) t += v
    return t
  }
  const ranked = foldLaneTotals(
    lanes.map((lane) => ({ lane, label: laneLabel(lane), value: completeTotal(lane) })),
    { max: MAX_CHART_LANES },
  )
  const keptLanes = ranked.totals.filter((t) => t.lane !== FOLDED_LANE_ID).map((t) => t.lane)
  const foldedLanes = ranked.folded.map((f) => f.lane)
  const remainderLabel = opts.remainderLabel ?? FOLDED_LANE_LABEL

  const laneWindowTotal = (lane: string): number => {
    let t = 0
    for (const v of byLane.get(lane)?.values() ?? []) t += v
    return t
  }

  const series: WeeklyLaneSeries[] = keptLanes.map((lane) => ({
    name: laneLabel(lane),
    key: lane,
    data: weeks.map((x) => ({ x, y: byLane.get(lane)?.get(x) ?? 0 })),
  }))
  const remainderByWeek: Record<string, Array<{ lane: string; label: string; usd: number }>> = {}
  if (foldedLanes.length > 0) {
    series.push({
      name: remainderLabel,
      key: FOLDED_LANE_ID,
      data: weeks.map((x) => ({
        x,
        y: foldedLanes.reduce((a, lane) => a + (byLane.get(lane)?.get(x) ?? 0), 0),
      })),
    })
    for (const w of weeks) {
      const items = foldedLanes
        .map((lane) => ({ lane, label: laneLabel(lane), usd: byLane.get(lane)?.get(w) ?? 0 }))
        .filter((i) => i.usd !== 0)
      if (items.length > 0) remainderByWeek[w] = items
    }
  }

  const shareSeries: WeeklyLaneSeries[] = series.map((s) => ({
    name: s.name,
    key: s.key,
    data: weeks.map((x) => ({ x, y: 0 })),
  }))
  weeks.forEach((w, wi) => {
    const values = series.map((s) => s.data[wi]?.y ?? 0)
    const weekTotal = values.reduce((a, v) => a + v, 0)
    if (weekTotal <= 0) return
    const shares = allocateCents(
      values.map((v) => (v / weekTotal) * 100),
      100,
    )
    shares.forEach((pct, si) => {
      shareSeries[si]!.data[wi]!.y = pct
    })
  })

  return {
    weeks,
    inProgressWeek,
    series,
    shareSeries,
    laneIds: series.map((s) => s.key),
    folded: ranked.folded.map((f) => ({
      lane: f.lane,
      label: f.label,
      total: laneWindowTotal(f.lane),
    })),
    remainderByWeek,
    totalUsd,
    delta: computeCompositionDelta(
      cells.filter((c) => weekSet.has(c.weekStart)),
      completeWeeks,
    ),
  }
}

export function computePeakDay(
  series: ReadonlyArray<{ data: ReadonlyArray<{ x: string; y: number | null }> }>,
  opts: { excludeFrom?: string } = {},
): { day: string; totalUsd: number } | null {
  const byDay = new Map<string, number>()
  for (const s of series) {
    for (const p of s.data) {
      if (opts.excludeFrom && p.x >= opts.excludeFrom) continue
      byDay.set(p.x, (byDay.get(p.x) ?? 0) + (p.y ?? 0))
    }
  }
  let best: { day: string; totalUsd: number } | null = null
  for (const [day, totalUsd] of byDay) {
    if (!best || totalUsd > best.totalUsd || (totalUsd === best.totalUsd && day < best.day)) {
      best = { day, totalUsd }
    }
  }
  return best && best.totalUsd > 0 ? best : null
}
