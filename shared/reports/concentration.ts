export type ConcentrationSegmentKey = 'power' | 'heavy' | 'typical' | 'light'

export interface ConcentrationSegmentStat {
  key: ConcentrationSegmentKey
  label: string
  count: number
  totalUsd: number
  sharePct: number
  avgUsd: number
  medianUsd: number
}

export type ConcentrationCohortKey = 'top1' | 'next9' | 'next40' | 'bottom50'

export interface ConcentrationCohortStat {
  key: ConcentrationCohortKey
  label: string
  count: number
  totalUsd: number
  sharePct: number
}

export interface ConcentrationStats {
  activeUsers: number
  totalUsd: number
  top1: number
  top5: number
  top10: number
  medianUsd: number
  segments: ConcentrationSegmentStat[]
  cohorts: ConcentrationCohortStat[]
}

const SEGMENT_LABELS: Record<ConcentrationSegmentKey, string> = {
  power: 'Power users',
  heavy: 'Heavy users',
  typical: 'Typical users',
  light: 'Light users',
}

export function computeConcentration(costsDesc: number[]): ConcentrationStats {
  const n = costsDesc.length
  const total = costsDesc.reduce((a, c) => a + c, 0)
  if (n === 0 || total <= 0) {
    return {
      activeUsers: n,
      totalUsd: total,
      top1: 0,
      top5: 0,
      top10: 0,
      medianUsd: 0,
      segments: [],
      cohorts: [],
    }
  }

  const cutAt = (p: number): number => Math.max(1, Math.round(n * p))

  const topShare = (p: number): number => {
    const s = costsDesc.slice(0, cutAt(p)).reduce((a, c) => a + c, 0)
    return s / total
  }

  const k1 = cutAt(0.01)
  const k10 = cutAt(0.1)
  const k50 = cutAt(0.5)
  const cohortBands: { key: ConcentrationCohortKey; label: string; from: number; to: number }[] = [
    { key: 'top1', label: 'Top 1%', from: 0, to: k1 },
    { key: 'next9', label: 'Next 9%', from: k1, to: k10 },
    { key: 'next40', label: 'Next 40%', from: k10, to: k50 },
    { key: 'bottom50', label: 'Bottom 50%', from: k50, to: n },
  ]
  const cohorts: ConcentrationCohortStat[] = cohortBands
    .filter((b) => b.to > b.from)
    .map((b) => {
      const rows = costsDesc.slice(b.from, b.to)
      const sum = rows.reduce((a, c) => a + c, 0)
      return { key: b.key, label: b.label, count: rows.length, totalUsd: sum, sharePct: sum / total }
    })

  const nPower = Math.max(1, Math.round(n * 0.05))
  const nHeavy = Math.max(1, Math.round(n * 0.15))
  const nLight = Math.max(1, Math.round(n * 0.25))
  const typicalEnd = n - nLight
  const slices: { key: ConcentrationSegmentKey; rows: number[] }[] = [
    { key: 'power', rows: costsDesc.slice(0, nPower) },
    { key: 'heavy', rows: costsDesc.slice(nPower, nPower + nHeavy) },
    { key: 'typical', rows: costsDesc.slice(nPower + nHeavy, typicalEnd) },
    { key: 'light', rows: costsDesc.slice(typicalEnd) },
  ]

  const segments: ConcentrationSegmentStat[] = slices.map((s) => {
    const count = s.rows.length
    const sum = s.rows.reduce((a, c) => a + c, 0)
    const asc = [...s.rows].sort((a, b) => a - b)
    const medianUsd = count > 0 ? asc[Math.floor(count / 2)]! : 0
    return {
      key: s.key,
      label: SEGMENT_LABELS[s.key],
      count,
      totalUsd: sum,
      sharePct: total > 0 ? sum / total : 0,
      avgUsd: count > 0 ? sum / count : 0,
      medianUsd,
    }
  })

  const allAsc = [...costsDesc].sort((a, b) => a - b)
  return {
    activeUsers: n,
    totalUsd: total,
    top1: topShare(0.01),
    top5: topShare(0.05),
    top10: topShare(0.1),
    medianUsd: allAsc[Math.floor(n / 2)]!,
    segments,
    cohorts,
  }
}
