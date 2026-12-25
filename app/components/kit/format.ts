import { fmtUsd } from '../../composables/useFormat'
import { codexLowerBoundUsd } from '#shared/usage/openai-surface'
import { monthLongWords, monthShort } from '#shared/format/month-words'

export const AT_LEAST_REASON = 'Some usage is missing or has no price yet, so it is at least this much'

// why(invariant): whole dollars from $10, cents under it, so a small amount never reads as $0.
export const kitUsd = (usd: number): string => fmtUsd(usd, { whole: Math.abs(usd) >= 10 || usd === 0 })

// why(invariant): a floor is rounded down at the precision it is shown in, so "at least" never names more than is known.
export const kitFloorUsd = (usd: number): string => kitUsd(usd >= 10 ? Math.floor(usd) : codexLowerBoundUsd(usd))

export function kitAmount(usd: number, atLeast = false): string {
  if (!atLeast) return kitUsd(usd)
  return codexLowerBoundUsd(usd) > 0 ? `at least ${kitFloorUsd(usd)}` : 'No price yet'
}

// why(invariant): one point of a series that leaves usage out. A point at $0 has nothing priced, which is not the same as no use.
export const kitPoint = (usd: number, atLeast: boolean): string => (atLeast && codexLowerBoundUsd(usd) <= 0 ? 'nothing with a price' : kitAmount(usd, atLeast))

export function kitPercent(share: number): string {
  if (share <= 0) return '0%'
  return share < 0.01 ? '<1%' : `${Math.round(share * 100)}%`
}

export const hatch = (ink: string, ground: string): string => `repeating-linear-gradient(115deg, ${ink} 0 4px, ${ground} 4px 8px)`

// why(invariant): a day or month bucket is already a UTC name, so it is read from its own text and never converted.
export function pointName(point: string): string {
  if (point.length === 7) return monthLongWords(point, true)
  return `${Number(point.slice(8, 10))} ${monthLongWords(point)}`
}

export function shortPointName(point: string): string {
  if (point.length === 7) return pointName(point)
  return `${Number(point.slice(8, 10))} ${monthShort(Number(point.slice(5, 7))) ?? ''}`
}

export function pointTick(point: string): string {
  if (point.length === 7) return monthShort(Number(point.slice(5, 7))) ?? point
  return String(Number(point.slice(8, 10)))
}
