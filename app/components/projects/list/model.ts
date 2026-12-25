import type { ProjectCard } from '#shared/schemas/usage'
import { utcDayOfMonth } from '#shared/reports/clock'
import { denseDays } from '#shared/reports/day-axis'
import { closeOnFillingDay } from '../../../utils/spark-filling'
import { budgetState, type BudgetState } from '../../kit/state'

export type StandKey = 'over' | 'heading-over' | 'on-budget' | 'under'
export const STAND_KEYS: readonly StandKey[] = ['over', 'heading-over', 'on-budget', 'under']

export interface ProjectState {
  state: BudgetState | 'neutral'
  label?: string
}

export interface ProjectRow {
  card: ProjectCard
  used: number
  budget: number | null
  forecast: number | null
  atLeast: boolean
  mine: number
  standing: ProjectState
  rising: boolean
  days: number[]
  partialLast: boolean
}

export interface ProjectClock {
  today: string | null
  settled: string | null
  daysInMonth: number
  // why(invariant): set for the last whole month, which is read as facts: no pace and nothing still filling.
  lastMonth: { last_day: string; days_in_month: number } | null
}

// why(invariant): an agent total with a gap, or usage with no price, makes the total a floor: it can show a project over its budget, never under it.
const incomplete = (p: ProjectCard) => p.agent_incomplete === true
const floor = (p: ProjectCard) => p.lower_bound === true || !!p.dollars_incomplete

function standingOf(p: ProjectCard, used: number, budget: number | null, forecast: number | null, c: ProjectClock): ProjectState {
  if (budget === null) return { state: 'neutral', label: 'No budget' }
  if (incomplete(p)) return { state: 'neutral', label: 'Incomplete' }
  if (used > budget) return { state: 'over' }
  if (floor(p)) return { state: 'neutral', label: 'Incomplete' }
  if (!c.lastMonth && !(used > 0)) return { state: 'neutral', label: 'Not started' }
  if (!c.lastMonth && forecast === null) return { state: 'neutral', label: 'Too early to say' }
  return { state: budgetState(used, forecast, budget)! }
}

function daysOf(p: ProjectCard, c: ProjectClock): { days: number[]; partialLast: boolean } {
  const byDay = new Map(p.spark.map((d) => [d.day, Number(d.cost_usd)]))
  if (c.lastMonth) {
    return { days: denseDays(c.lastMonth.last_day, c.lastMonth.days_in_month).map((day) => byDay.get(day) ?? 0), partialLast: false }
  }
  const { today, settled } = c
  if (!today || !settled) return { days: [], partialLast: false }
  const settledCount = utcDayOfMonth(today) - 1
  const days = (settledCount > 0 ? denseDays(settled, settledCount) : []).map((day) => byDay.get(day) ?? 0)
  const closed = closeOnFillingDay(days, `${today.slice(0, 7)}-01`, p.agent_still_filling ?? [], settled, byDay)
  if (closed) return { days: closed.data, partialLast: closed.partial }
  const todayUsd = byDay.get(today)
  if (todayUsd === undefined) return { days, partialLast: false }
  return { days: [...days, todayUsd], partialLast: true }
}

export function projectRow(p: ProjectCard, c: ProjectClock): ProjectRow {
  const used = Number(p.mtd_cost_usd)
  const budget = Number(p.allocation_usd) > 0 ? Number(p.allocation_usd) : null
  // why(invariant): the server's own month end, the project page's method; nothing is projected here.
  const forecast = c.lastMonth || p.forecast_end_usd === null ? null : Number(p.forecast_end_usd)
  return {
    card: p,
    used,
    budget,
    forecast,
    atLeast: floor(p) || incomplete(p),
    mine: Number(p.mine_mtd_usd),
    // why(invariant): it is about the last 7 settled days, so a month that is over never carries it.
    rising: !c.lastMonth && p.velocity.is_flagged,
    standing: p.ended ? { state: 'neutral', label: 'Ended' } : standingOf(p, used, budget, forecast, c),
    ...daysOf(p, c),
  }
}

const RANK: Record<BudgetState | string, number> = { over: 0, 'heading-over': 1, 'on-budget': 2, under: 3, 'Too early to say': 4, Incomplete: 4, 'Not started': 5, 'No budget': 6, Ended: 7 }

export const rowRank = (r: ProjectRow): number => RANK[r.standing.label ?? r.standing.state] ?? 4

export const byStanding = (a: ProjectRow, b: ProjectRow): number => rowRank(a) - rowRank(b) || a.card.code.localeCompare(b.card.code, 'en')

export interface ProjectsTotal {
  used: number
  budget: number | null
  forecast: number | null
  atLeast: boolean
  // why(invariant): spend on projects with no budget is stated beside the figure, never set against the other projects' budgets.
  unbudgeted: number
}

const sum = (rows: readonly ProjectRow[], of: (r: ProjectRow) => number) => rows.reduce((a, r) => a + of(r), 0)

export function projectsTotal(rows: readonly ProjectRow[]): ProjectsTotal {
  const budgeted = rows.filter((r) => r.budget !== null)
  const inFigure = budgeted.length ? budgeted : rows
  const forecast = budgeted.length && budgeted.every((r) => r.forecast !== null || (r.card.ended && !r.atLeast && r.used >= 0))
  return {
    used: sum(inFigure, (r) => r.used),
    budget: budgeted.length ? sum(budgeted, (r) => r.budget!) : null,
    forecast: forecast ? sum(budgeted, (r) => r.forecast ?? r.used) : null,
    atLeast: inFigure.some((r) => r.atLeast),
    unbudgeted: budgeted.length ? sum(rows.filter((r) => r.budget === null), (r) => r.used) : 0,
  }
}
