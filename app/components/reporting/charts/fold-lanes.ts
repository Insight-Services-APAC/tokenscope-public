
export interface LanePoint {
  x: string
  y: number
}

export interface LaneSeries {
  lane: string
  label: string
  data: LanePoint[]
}

export interface LaneTotal {
  lane: string
  label: string
  value: number
}

export const MAX_CHART_LANES = 5

export const FOLDED_LANE_ID = 'other-lanes'
export const FOLDED_LANE_LABEL = 'Other surfaces'

export interface FoldedLaneSeries {
  series: LaneSeries[]
  folded: Array<{ lane: string; label: string; total: number }>
}

export interface FoldedLaneTotals {
  totals: LaneTotal[]
  folded: Array<{ lane: string; label: string; total: number }>
}

function seriesTotal(s: LaneSeries): number {
  let t = 0
  for (const p of s.data) t += p.y
  return t
}

function keptLanes<T>(rows: readonly T[], total: (row: T) => number, max: number): Set<T> {
  if (rows.length <= max) return new Set(rows)
  const ranked = rows
    .map((row, index) => ({ row, index, total: total(row) }))
    .sort((a, b) => b.total - a.total || a.index - b.index)
  return new Set(ranked.slice(0, Math.max(0, max - 1)).map((r) => r.row))
}

export function foldLaneSeries(
  series: readonly LaneSeries[],
  opts: { max?: number } = {},
): FoldedLaneSeries {
  const max = opts.max ?? 6
  const keep = keptLanes(series, seriesTotal, max)
  if (keep.size === series.length) return { series: [...series], folded: [] }

  const kept = series.filter((s) => keep.has(s))
  const foldedSeries = series.filter((s) => !keep.has(s))
  const byX = new Map<string, number>()
  for (const s of foldedSeries) {
    for (const p of s.data) byX.set(p.x, (byX.get(p.x) ?? 0) + p.y)
  }
  const remainder: LaneSeries = {
    lane: FOLDED_LANE_ID,
    label: FOLDED_LANE_LABEL,
    data: [...byX.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([x, y]) => ({ x, y })),
  }
  return {
    series: [...kept, remainder],
    folded: foldedSeries.map((s) => ({ lane: s.lane, label: s.label, total: seriesTotal(s) })),
  }
}

export function foldLaneTotals(
  rows: readonly LaneTotal[],
  opts: { max?: number } = {},
): FoldedLaneTotals {
  const max = opts.max ?? 5
  const keep = keptLanes(rows, (r) => r.value, max)
  if (keep.size === rows.length) return { totals: [...rows], folded: [] }

  const kept = rows.filter((r) => keep.has(r))
  const folded = rows.filter((r) => !keep.has(r))
  const remainder: LaneTotal = {
    lane: FOLDED_LANE_ID,
    label: FOLDED_LANE_LABEL,
    value: folded.reduce((a, r) => a + r.value, 0),
  }
  return {
    totals: [...kept, remainder],
    folded: folded.map((r) => ({ lane: r.lane, label: r.label, total: r.value })),
  }
}
