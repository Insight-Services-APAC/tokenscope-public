export interface PerDeveloperPoint {
  day: string
  spendUsd: number
  activeDevelopers: number
  perDeveloperUsd: number | null
}

export interface PerDeveloperDelta {
  recent: number
  prior: number
  deltaPct: number | null
}

export interface PerDeveloperDeltas {
  perDeveloperUsd: PerDeveloperDelta
  activeDevelopers: PerDeveloperDelta
  totalSpendUsd: PerDeveloperDelta
}

export interface PerDeveloperSeries {
  window: { from: string; to: string }
  points: PerDeveloperPoint[]
  deltas: PerDeveloperDeltas | null
  deltaDays: number
}

export const PER_DEVELOPER_DELTA_DAYS = 30

export const ACTIVE_DEVELOPERS_NOTE =
  'Each point is that day’s distinct active developers, so a period figure is the mean of daily counts — not the number of distinct people over the period.'

export interface DailyMetricLike {
  day: string
  genuineUsd: number
  activeUsers: number
}

function delta(recent: number, prior: number): PerDeveloperDelta {
  return { recent, prior, deltaPct: prior > 0 ? (recent - prior) / prior : null }
}

export function buildPerDeveloperSeries(
  daily: readonly DailyMetricLike[],
  window: { from: string; to: string },
  deltaDays: number = PER_DEVELOPER_DELTA_DAYS,
): PerDeveloperSeries {
  const points: PerDeveloperPoint[] = daily.map((d) => ({
    day: d.day,
    spendUsd: d.genuineUsd,
    activeDevelopers: d.activeUsers,
    perDeveloperUsd: d.activeUsers > 0 ? d.genuineUsd / d.activeUsers : null,
  }))

  if (points.length < deltaDays * 2) {
    return { window, points, deltas: null, deltaDays }
  }

  const recent = points.slice(-deltaDays)
  const prior = points.slice(-deltaDays * 2, -deltaDays)
  const sumSpend = (rows: PerDeveloperPoint[]) => rows.reduce((a, r) => a + r.spendUsd, 0)
  const sumActive = (rows: PerDeveloperPoint[]) => rows.reduce((a, r) => a + r.activeDevelopers, 0)
  const perHead = (rows: PerDeveloperPoint[]) => {
    const active = sumActive(rows)
    return active > 0 ? sumSpend(rows) / active : 0
  }

  return {
    window,
    points,
    deltaDays,
    deltas: {
      perDeveloperUsd: delta(perHead(recent), perHead(prior)),
      activeDevelopers: delta(
        sumActive(recent) / recent.length,
        sumActive(prior) / prior.length,
      ),
      totalSpendUsd: delta(sumSpend(recent), sumSpend(prior)),
    },
  }
}
