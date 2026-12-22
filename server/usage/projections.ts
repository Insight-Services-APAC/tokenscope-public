export interface RunRate {
  projected_month_end_usd: string
  days_elapsed: number
  days_in_month: number
  method: 'linear-mtd'
  is_projection: boolean
}

export function runRate(mtdUsd: number, now: Date): RunRate {
  const daysInMonth = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0),
  ).getUTCDate()
  const daysElapsed = now.getUTCDate()
  const projected = daysElapsed > 0 ? (mtdUsd * daysInMonth) / daysElapsed : mtdUsd
  return {
    projected_month_end_usd: projected.toFixed(2),
    days_elapsed: daysElapsed,
    days_in_month: daysInMonth,
    method: 'linear-mtd',
    is_projection: daysElapsed > 0 && daysElapsed < daysInMonth,
  }
}

export type QuotaProjection =
  | { state: 'no-quota' }
  | { state: 'no-spend' }
  | { state: 'exhausted'; over_usd: string }
  | { state: 'projected'; date: string }
  | { state: 'not-at-this-pace' }
  | { state: 'shared' }

export function quotaProjection(
  mtdUsd: number,
  quotaUsd: number,
  now: Date,
): QuotaProjection {
  if (quotaUsd <= 0) return { state: 'no-quota' }
  if (mtdUsd <= 0) return { state: 'no-spend' }
  if (mtdUsd >= quotaUsd) return { state: 'exhausted', over_usd: (mtdUsd - quotaUsd).toFixed(2) }
  const daysElapsed = now.getUTCDate()
  if (daysElapsed <= 0) return { state: 'not-at-this-pace' }
  const dailyRate = mtdUsd / daysElapsed
  const daysToExhaust = quotaUsd / dailyRate
  const ceiled = Math.ceil(daysToExhaust)
  const exhaustDayOfMonth =
    (ceiled - 1) * dailyRate >= quotaUsd - 0.005 ? ceiled - 1 : ceiled
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)
  const projected = monthStart + (exhaustDayOfMonth - 1) * 86_400_000
  const nextMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)
  if (projected >= nextMonth) return { state: 'not-at-this-pace' }
  return { state: 'projected', date: new Date(projected).toISOString().slice(0, 10) }
}

export function exhaustionDate(
  mtdUsd: number,
  allocationUsd: number,
  now: Date,
): string | null {
  const p = quotaProjection(mtdUsd, allocationUsd, now)
  if (p.state === 'exhausted') return now.toISOString().slice(0, 10)
  return p.state === 'projected' ? p.date : null
}
