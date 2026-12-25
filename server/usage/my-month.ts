import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { shiftUtcDay, type ServerClock } from '../../shared/reports/clock'
import type { CubeCell, MyMonthResponse, MyMonthsResponse, SpendCube } from '../../shared/schemas/my-month'
import { resolveClosedWindowGates, resolveRollupCoverage, type RollupGate } from './rollup-gate'
import { archivedThroughOnce, spendByTool, spendCube, spendFirstDay, spendFirstDayEver, type SpendWindow } from './spend'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export const monthFirstDay = (month: string): string => `${month}-01`
export const previousMonthOf = (month: string): string => shiftUtcDay(monthFirstDay(month), -1).slice(0, 7)
const nextMonthFirstDay = (month: string): string => shiftUtcDay(monthFirstDay(month), 32).slice(0, 7) + '-01'

// why(invariant): the current month runs to the request's own now, any other month is read whole.
export function monthSpendWindow(month: string, clock: ServerClock): SpendWindow {
  const startIso = `${monthFirstDay(month)}T00:00:00.000Z`
  const endIso = month === clock.today.slice(0, 7) ? clock.now : `${nextMonthFirstDay(month)}T00:00:00.000Z`
  return { startIso, endIso }
}

export const cubeTotal = (cube: SpendCube): number => cube.cells.reduce((a, c) => a + c[6], 0)

const micro = (usd: number): number => Math.round(usd * 1e6) / 1e6

export async function loadMyMonth(tx: Tx, args: { teammateId: string; clock: ServerClock; month: string }): Promise<MyMonthResponse> {
  const { teammateId, clock, month } = args
  const currentMonth = clock.today.slice(0, 7)
  const before = previousMonthOf(month)
  const windows = [monthSpendWindow(month, clock), monthSpendWindow(before, clock)]
  const coverage = await resolveRollupCoverage(tx, clock.now, teammateId)
  const [gate, previousGate] = await resolveClosedWindowGates(tx, coverage, windows, clock.now, teammateId, ['month', 'previous'])
  const archivedThrough = archivedThroughOnce(tx)
  const query = (window: SpendWindow, gated: RollupGate | null | undefined) => ({
    scope: { teammateId, gate: gated ?? null },
    window,
    clock,
    archivedThrough,
  })
  const [{ cube }, previous, firstDay] = await Promise.all([
    spendCube(tx, query(windows[0]!, gate), { axis: 'day' }),
    spendByTool(tx, query(windows[1]!, previousGate)),
    // why(invariant): the gates prove only the two months read, and this is the first day of all.
    spendFirstDayEver(tx, teammateId, clock.now),
  ])
  const previousHasUsage = previous.rows.length > 0
  // why(invariant): a person who started today has nothing in the rollup yet, so the month read itself can be the first.
  const seen = [firstDay?.slice(0, 7), previousHasUsage ? before : undefined, cube.cells.length > 0 ? month : undefined]
    .filter((m): m is string => m !== undefined)
    .sort()
  const firstMonth = seen[0] ?? null
  const perDay = new Map(previous.days.map((d) => [d.key, d.usd]))
  const days: number[] = []
  for (let day = monthFirstDay(before); day.startsWith(before); day = shiftUtcDay(day, 1)) days.push(micro(perDay.get(day) ?? 0))
  return {
    month,
    is_current: month === currentMonth,
    today: clock.today,
    settled_through: clock.settledThrough,
    first_month: firstMonth,
    cube,
    previous: firstMonth !== null && firstMonth <= before
      ? { month: before, days, at_least: previous.rows.some((r) => r.unpriced) }
      : null,
  }
}

export const MONTHS_KEPT = 24

const monthsBefore = (month: string, n: number): string => {
  let out = month
  for (let i = 0; i < n; i++) out = previousMonthOf(out)
  return out
}

export async function loadMyMonths(tx: Tx, args: { teammateId: string; clock: ServerClock }): Promise<MyMonthsResponse> {
  const { teammateId, clock } = args
  const currentMonth = clock.today.slice(0, 7)
  const [rolledFirstDay, coverage] = await Promise.all([spendFirstDay(tx, teammateId, true), resolveRollupCoverage(tx, clock.now, teammateId)])
  const earliest = monthsBefore(currentMonth, MONTHS_KEPT - 1)
  // why(invariant): every kept month is asked for, so a month the rollup does not hold is read from the ledger rather than left out; the empty months before the first are cut off afterwards.
  const window = { startIso: `${monthFirstDay(earliest)}T00:00:00.000Z`, endIso: clock.now }
  const [gate] = await resolveClosedWindowGates(tx, coverage, [window], clock.now, teammateId, ['months'])
  const { cube } = await spendCube(tx, { scope: { teammateId, gate: gate ?? null }, window, clock }, { axis: 'month' })
  const firsts = [rolledFirstDay?.slice(0, 7), ...cube.cells.map((c) => cube.points[c[0]]), currentMonth]
    .filter((m): m is string => m !== undefined)
    .sort()
  const from = Math.max(0, cube.points.indexOf(firsts[0]! < earliest ? earliest : firsts[0]!))
  const cells = cube.cells.map((c): CubeCell => {
    const [point, ...rest] = c
    return [point - from, ...rest]
  })
  return { today: clock.today, cube: { ...cube, points: cube.points.slice(from), cells } }
}

export async function loadMyMonthCube(tx: Tx, args: { teammateId: string; clock: ServerClock; month: string }): Promise<SpendCube> {
  const { teammateId, clock, month } = args
  const window = monthSpendWindow(month, clock)
  const coverage = await resolveRollupCoverage(tx, clock.now, teammateId)
  const [gate] = await resolveClosedWindowGates(tx, coverage, [window], clock.now, teammateId, ['month'])
  return (await spendCube(tx, { scope: { teammateId, gate: gate ?? null }, window, clock }, { axis: 'day' })).cube
}
