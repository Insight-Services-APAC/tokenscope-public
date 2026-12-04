import { daysInMonthUtc, monthKeyUtc, utcDayOfMonth } from '../utils/period'
import type { CopilotPoolProjection, Forecast } from '../../shared/reports/types'

export interface SpendSourceRow {
  source: string
  costUsd: number
}

export function isMeteredSource(source: string): boolean {
  return !(source.startsWith('copilot-seat:') || source === 'copilot-overage')
}

export function meteredMtd(rows: SpendSourceRow[]): number {
  return rows.reduce((sum, r) => (isMeteredSource(r.source) ? sum + r.costUsd : sum), 0)
}

export function projectCopilotOverage(projectedCreditsUsd: number, poolUsd: number): number {
  return poolUsd > 0 ? Math.max(0, projectedCreditsUsd - poolUsd) : 0
}

export interface ForecastInput {
  requestedMonth: string
  now: Date
  asOf: Date | null
  meteredMtdUsd: number
  copilot?: {
    seatFinalUsd: number
    creditsMtdUsd: number
    poolUsd: number
  }
}

export function forecastForMonth(input: ForecastInput): Forecast | null {
  const { requestedMonth, now, asOf, meteredMtdUsd, copilot } = input

  if (requestedMonth !== monthKeyUtc(now)) return null

  const anchor = asOf ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
  const daysInMonth = daysInMonthUtc(anchor)
  const daysElapsed = Math.max(1, utcDayOfMonth(anchor))
  const factor = daysInMonth / daysElapsed

  const meteredProjectedUsd = meteredMtdUsd * factor

  let copilotProjection: CopilotPoolProjection | undefined
  if (copilot) {
    const projectedCreditsUsd = copilot.creditsMtdUsd * factor
    const projectedOverageUsd = projectCopilotOverage(projectedCreditsUsd, copilot.poolUsd)
    copilotProjection = {
      seatFinalUsd: copilot.seatFinalUsd,
      creditsMtdUsd: copilot.creditsMtdUsd,
      projectedCreditsUsd,
      poolUsd: copilot.poolUsd,
      projectedOverageUsd,
      spendClass: 'estimated',
    }
  }

  const projectedUsd =
    meteredProjectedUsd +
    (copilotProjection ? copilotProjection.seatFinalUsd + copilotProjection.projectedOverageUsd : 0)

  return {
    asOfDate: asOf ? asOf.toISOString().slice(0, 10) : null,
    daysElapsed,
    dayOfMonth: utcDayOfMonth(now),
    daysInMonth,
    factor,
    meteredMtdUsd,
    meteredProjectedUsd,
    ...(copilotProjection ? { copilot: copilotProjection } : {}),
    projectedUsd,
  }
}
