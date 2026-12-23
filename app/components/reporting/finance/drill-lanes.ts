import type { FinancePricedLane } from '../finance-report-types'

export interface DominantLane {
  lane: string
  label: string
  usd: number
  sharePct: number | null
  othersCount: number
  others: FinancePricedLane[]
}

export function dominantLaneOf(lanes: readonly FinancePricedLane[], chargeUsd: number): DominantLane | null {
  if (lanes.length === 0 || chargeUsd <= 0) return null
  let top = lanes[0]!
  for (const l of lanes) {
    if (l.usd > top.usd) top = l
  }
  const others = lanes.filter((l) => l !== top).sort((a, b) => b.usd - a.usd)
  const hasNegative = lanes.some((l) => l.usd < 0)
  return {
    lane: top.lane,
    label: top.label,
    usd: top.usd,
    sharePct: hasNegative ? null : top.usd / chargeUsd,
    othersCount: others.length,
    others,
  }
}
