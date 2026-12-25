import { budgetState, type BudgetState } from '../kit/state'
import { toolColour } from '../usage/tool-colours'
import type { MyProjectPart, SpendCube } from '#shared/schemas/my-month'
import { forecastEnd } from '#shared/projects/forecast'
import { shiftUtcDay } from '#shared/reports/clock'
import { cubeTotal, foldCube } from '#shared/usage/cube'

export interface MonthPace {
  month: string
  daysElapsed: number
  daysInMonth: number
}

export interface ProjectTool {
  key: string
  label: string
  usd: number
  colour: string
  at_least: boolean
}

export interface ProjectView {
  code: string
  name: string
  manages: boolean
  // why(invariant): false for a project that holds use of this month but that the person is not on today; its page is not theirs to open.
  onIt: boolean
  ended: boolean
  used: number
  atLeast: boolean
  part: number | null
  equalSplit: boolean
  forecast: number | null
  state: BudgetState | null
  series: number[]
  tools: ProjectTool[]
}

// why(invariant): a floor or an ended project has no honest month end, so none is projected; it can still be over.
// why(invariant): the project page's own forecast, so a project the person has alone ends the month on one figure everywhere.
export function monthEnd(used: number, series: readonly number[], floor: boolean, pace: MonthPace): number | null {
  // why(invariant): use with no day behind it means the two reads disagree, so there is no pace to go by.
  if (floor || pace.daysElapsed < 1 || (used > 0 && !series.some((usd) => usd > 0))) return null
  const from = `${pace.month}-01`
  return forecastEnd({
    from,
    through: shiftUtcDay(from, pace.daysElapsed - 1),
    daysTotal: pace.daysInMonth,
    settledDays: pace.daysElapsed - 1,
    used,
    people: new Map(series.map((usd, i) => [shiftUtcDay(from, i), usd])),
  })
}

// why(invariant): with a feed late every amount may be short, as with a price missing: no month end and no verdict short of "over".
export function projectViews(projects: readonly MyProjectPart[], cube: SpendCube, pace: MonthPace, late = false): ProjectView[] {
  const ended = new Set(cube.projects.filter((p) => p.ended).map((p) => p.key))
  return projects
    .map((p): ProjectView => {
      const used = Number(p.used_usd)
      const part = p.part_usd === null ? null : Number(p.part_usd)
      const { series } = cubeTotal(cube, { project: p.code })
      const floor = p.at_least || late
      const forecast = ended.has(p.code) ? null : monthEnd(used, series, floor, pace)
      const tools = foldCube(cube, 'tool', { project: p.code })
      return {
        code: p.code,
        name: p.name,
        manages: p.role === 'manager',
        onIt: p.role !== 'none',
        ended: ended.has(p.code),
        used,
        atLeast: p.at_least || (late && used > 0),
        part,
        equalSplit: p.equal_split,
        forecast,
        state: floor && part !== null && used <= part ? null : budgetState(used, forecast, part, true),
        series,
        tools: tools.map((t) => ({ key: t.key, label: t.label, usd: t.usd, colour: toolColour(t.key), at_least: t.at_least })),
      }
    })
    .sort((a, b) => Number(a.ended) - Number(b.ended) || b.used - a.used || (a.code < b.code ? -1 : 1))
}
