import type { ProjectOutlookResponse } from '#shared/schemas/project-outlook'
import type { SpendCube } from '#shared/schemas/my-month'
import { isSpendFloor } from '#shared/projects/spend-floor'
import { monthLongWords } from '#shared/format/month-words'
import { cubeTotal, pointStats } from '#shared/usage/cube'
import { budgetState } from '../../kit/state'
import type { ProjectState } from '../list/model'


export function outlookState(o: ProjectOutlookResponse): ProjectState {
  const budget = Number(o.budget_usd ?? 0)
  const used = Number(o.used_usd)
  const unknown = !!o.dollars_incomplete || (o.incomplete_reasons?.length ?? 0) > 0
  if (!(budget > 0)) return { state: 'neutral', label: 'No budget' }
  if (unknown) return { state: 'neutral', label: 'Incomplete' }
  if (used > budget) return { state: 'over' }
  if (isSpendFloor(o)) return { state: 'neutral', label: 'Incomplete' }
  if (o.project.ended) return { state: 'neutral', label: 'Ended' }
  return { state: budgetState(used, o.forecast_end_usd === null ? null : Number(o.forecast_end_usd), budget)! }
}

// why(invariant): a month's daily amounts are read back from the running totals, which works only while every day has its own point.
export function monthDays(o: ProjectOutlookResponse): { days: number[]; partialLast: boolean } | null {
  const { actual, budget_changes } = o.chart
  if (o.frame.kind !== 'month' || budget_changes?.length || actual.length !== o.frame.days_gone + 1) return null
  const days = actual.slice(1).map((p, i) => Math.max(0, Math.round((p.usd - actual[i]!.usd) * 100) / 100))
  return { days, partialLast: actual.at(-1)!.partial }
}

export interface Going {
  label: string
  value: number
  day?: string
  atLeast?: boolean
}

const sum = (series: readonly number[]) => series.reduce((a, v) => a + v, 0)

export function previousMonthFigure(o: ProjectOutlookResponse | null): Going[] {
  const p = o?.previous_month
  return p ? [{ label: `All ${monthLongWords(p.month)}`, value: Number(p.usd), atLeast: p.at_least }] : []
}

export function goingFromCube(cube: SpendCube): Going[] {
  const { series, at_least: atLeast } = cubeTotal(cube)
  const settled = series.filter((_, i) => cube.points[i] !== cube.partial)
  const stats = pointStats(series, cube.points, cube.partial)
  const day = cube.axis === 'day'
  // why(invariant): with usage that has no price, no day can be called the biggest or the usual one.
  return [
    ...(day ? [{ label: 'Last 7 days', value: sum(settled.slice(-7)), atLeast }] : []),
    ...(day && settled.length > 7 ? [{ label: 'The 7 before', value: sum(settled.slice(-14, -7)), atLeast }] : []),
    ...(stats.biggest && !atLeast ? [{ label: day ? 'Biggest day' : 'Biggest month', value: stats.biggest.usd, day: stats.biggest.point }] : []),
    ...(atLeast ? [] : [{ label: day ? 'Usual day' : 'Usual month', value: stats.usual }]),
  ]
}
