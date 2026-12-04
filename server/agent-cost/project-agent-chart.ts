import { shiftUtcDay } from '../../shared/reports/clock'
import { agentFillingEstimateUsd } from './project-agent-cost'
import type { ProjectAgentTotals } from './project-agent-totals'

// why(invariant): the page's agent chart data (daily cost, still-filling days, the estimate for them) rides next to the totals; the filling-day estimate is the budget outlook's own rule through agentFillingEstimateUsd, never a second one.
export interface ProjectAgentChart {
  cost_usd: string
  daily: { day: string; cost_usd: string }[]
  still_filling: string[]
  filling_estimate_usd: string
}

export function projectAgentChart(
  totals: ProjectAgentTotals,
  win: { fromDay: string; throughDay: string; today: string },
): ProjectAgentChart {
  // why(invariant): daily values keep 4 decimals (the export's own figures are finer than cents), so a small steady spend still draws a line; the totals stay at cents.
  const daily = [...totals.daily].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, usd]) => ({ day, cost_usd: usd.toFixed(4) }))
  const stillFilling = totals.stillFillingDays.filter((d) => d >= win.fromDay && d <= win.throughDay)
  // why(invariant): the outlook's settled day is the day before today when the frame reaches today, else the frame's last day.
  const settledDay = win.throughDay === win.today ? shiftUtcDay(win.throughDay, -1) : win.throughDay
  const estimate = agentFillingEstimateUsd({
    daily: totals.daily,
    stillFilling,
    deliveredThrough: totals.deliveredThrough,
    firstTaggedDay: totals.firstTaggedDay,
    frameFrom: win.fromDay,
    frameThrough: win.throughDay,
    settledDay,
  })
  return { cost_usd: totals.costUsd.toFixed(2), daily, still_filling: stillFilling, filling_estimate_usd: estimate.toFixed(2) }
}

// why(invariant): a like-for-like month-on-month change compares the agents' cost only through the day the people side compares through (the last people event), on both sides.
export function agentCostThrough(daily: ReadonlyMap<string, number>, throughDay: string): number {
  let total = 0
  for (const [day, usd] of daily) if (day <= throughDay) total += usd
  return total
}
