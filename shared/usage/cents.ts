import { allocateCents } from './allocate-cents'
import { codexLowerBoundUsd } from './openai-surface'

export const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
export const toInt = (dollars: number): number => Math.round(dollars * 100)

// why(invariant): spend rows are stored to six decimals, so the sum is taken in millionths, whole numbers: exactly half a cent rounds up in any order of adding, as the database rounds it.
export const sumCents = (usd: readonly number[]): number => Math.round(usd.reduce((a, b) => a + Math.round(b * 1e6), 0) / 1e4)

export function toCents<T extends { usd: number }>(rows: readonly T[], keyOf: (r: T) => string, total?: number): Array<T & { cents: number }> {
  const order = rows.map((r, i) => ({ i, k: keyOf(r) })).sort((a, b) => cmp(a.k, b.k) || a.i - b.i)
  const cut = allocateCents(order.map((o) => rows[o.i]!.usd), total)
  const cents = new Array<number>(rows.length)
  order.forEach((o, n) => (cents[o.i] = toInt(cut[n]!)))
  return rows.map((r, i) => ({ ...r, cents: cents[i]! }))
}

// why(invariant): the one way a person's total is cut into the parts shown under it. A firm total: its parts add to it to the cent. A total that is "at least": every part is rounded down on its own, so the parts never add to more than it.
export function partCents<T extends { usd: number }>(rows: readonly T[], keyOf: (r: T) => string, totalUsd: number, floor: boolean): Array<T & { cents: number }> {
  if (floor) return rows.map((r) => ({ ...r, cents: toInt(codexLowerBoundUsd(r.usd)) }))
  return toCents(rows, keyOf, sumCents([totalUsd]) / 100)
}

// why(invariant): the parts come from a read of their own, so they take the total's cents only when the two differ by its rounding; a real difference is never hidden in a part.
export function partCentsNear<T extends { usd: number }>(rows: readonly T[], keyOf: (r: T) => string, totalCents: number, floor: boolean): Array<T & { cents: number }> {
  const own = sumCents(rows.map((r) => r.usd))
  return partCents(rows, keyOf, (Math.abs(own - totalCents) <= 1 ? totalCents : own) / 100, floor)
}

export const centsUsd = (cents: number): string => (cents / 100).toFixed(2)
