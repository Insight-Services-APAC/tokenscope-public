import { shiftUtcDay } from '../reports/clock'

export const PACE_DAYS = 14

const dayDiff = (a: string, b: string): number => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000)

export interface ForecastAgents {
  daily: ReadonlyMap<string, number>
  deliveredThrough: string | null
  firstTaggedDay: string | null
  stillFilling: readonly string[]
}

function agentPace(agent: ForecastAgents | null | undefined, frameFrom: string, settledDay: string): number {
  if (!agent?.deliveredThrough) return 0
  const end = agent.deliveredThrough < settledDay ? agent.deliveredThrough : settledDay
  const start = agent.firstTaggedDay && agent.firstTaggedDay > frameFrom ? agent.firstTaggedDay : frameFrom
  const n = Math.min(PACE_DAYS, dayDiff(start, end) + 1)
  if (n < 1) return 0
  let sum = 0
  for (let k = 0; k < n; k++) sum += agent.daily.get(shiftUtcDay(end, -k)) ?? 0
  return sum / n
}

// why(invariant): the one forecast of where a frame ends, so the project page and My projects state the same figure: what is used, plus the pace of the last settled days times the days left.
// why(invariant): the people's pace and the agents' pace are worked out apart, the agents' from their own delivered days; elapsed days still filling are estimated at the agents' pace, so they count as neither zero nor missing.
export function forecastEnd(a: {
  from: string
  through: string
  daysTotal: number
  settledDays: number
  used: number
  people: ReadonlyMap<string, number>
  agent?: ForecastAgents | null
}): number | null {
  const remaining = a.daysTotal - (dayDiff(a.from, a.through) + 1)
  if (a.settledDays < 1 || remaining <= 0) return null
  const n = Math.min(PACE_DAYS, a.settledDays)
  const settledDay = shiftUtcDay(a.from, a.settledDays - 1)
  let people = 0
  for (let k = 0; k < n; k++) people += a.people.get(shiftUtcDay(settledDay, -k)) ?? 0
  const agentRate = agentPace(a.agent, a.from, settledDay)
  let filling = 0
  for (const d of new Set(a.agent?.stillFilling ?? [])) if (d >= a.from && d <= a.through) filling += Math.max(0, agentRate - (a.agent!.daily.get(d) ?? 0))
  return a.used + filling + (people / n + agentRate) * remaining
}
