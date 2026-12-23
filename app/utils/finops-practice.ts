import {
  PRACTICE_MIN_JUDGED,
  PRACTICE_TOOLS,
  type PracticeCell,
  type PracticeChange,
  type PracticeTool,
  type PracticeToolColumn,
} from '#shared/finops/practice'
import { FINOPS_WINDOW_DAYS } from '#shared/finops/levers'
import type { CampaignMeasure } from '#shared/finops/campaigns'
import type { Vendor } from '#shared/usage/vendor'
import { vendorLaneColor } from '../composables/useChartScale'
import { peopleWord } from './finops-campaign'
import { valueScale } from './finops-campaign-chart'
import { formatDay, formatDayShort, usdCents } from './finops-format'

export type PracticeUnit = 'share' | 'usd'
export type Better = 'down' | 'up'
export type ShareCell = Extract<PracticeCell, { kind: 'share' }>

type OnePer<List extends readonly unknown[], Value> = { [I in keyof List]: Value }

const TOOL_LANES: OnePer<typeof PRACTICE_TOOLS, Vendor> = ['claude', 'copilot', 'openai']

export function toolColour(tool: PracticeTool): string {
  return vendorLaneColor(TOOL_LANES[PRACTICE_TOOLS.indexOf(tool)] ?? 'other')
}

export function shareText(v: number): string {
  if (v > 0 && v < 0.005) return '<1%'
  if (v < 1 && v >= 0.995) return '>99%'
  return `${Math.round(v * 100)}%`
}

export function practiceValue(unit: PracticeUnit, v: number): string {
  return unit === 'share' ? shareText(v) : usdCents(v)
}

export interface ChangeWords {
  text: string
  verdict: 'better' | 'worse' | null
}

const SAME_POINTS = 0.02
const SAME_COST_SHARE = 0.02
const FLOAT_ROOM = 1e-9

function aboutTheSame(unit: PracticeUnit, value: number, by: number): boolean {
  if (unit === 'share') return Math.abs(by) < SAME_POINTS - FLOAT_ROOM
  const before = value - by
  return Math.round(Math.abs(by) * 100) === 0 || Math.abs(by) < before * SAME_COST_SHARE - FLOAT_ROOM
}

export function changeWords(unit: PracticeUnit, better: Better, value: number, change: PracticeChange | null): ChangeWords | null {
  if (!change) return null
  const since = `since ${formatDayShort(change.sinceWeek)}`
  if (aboutTheSame(unit, value, change.by)) return { text: `about the same ${since}`, verdict: null }
  const direction: Better = change.by > 0 ? 'up' : 'down'
  const size = unit === 'usd' ? usdCents(Math.abs(change.by)) : `${Math.round(Math.abs(change.by) * 100)} points`
  return { text: `${direction} ${size} ${since}`, verdict: direction === better ? 'better' : 'worse' }
}

const wasWere = (n: number) => (n === 1 ? 'was' : 'were')

export function toolUseNote(t: Pick<PracticeToolColumn, 'active' | 'anyUse'>): string {
  const total = Math.max(t.active, t.anyUse)
  if (total === 0) return `Nobody used it in these ${FINOPS_WINDOW_DAYS} days`
  return `${t.active} of ${peopleWord(total)} who used it ${t.active === 1 ? 'sends' : 'send'} this detail`
}

export type ShareView = 'figure' | 'too-few' | 'nobody'

export function shareView(cell: ShareCell): ShareView {
  if (cell.state === 'too-few') return 'too-few'
  return cell.state === 'ok' && cell.value !== null ? 'figure' : 'nobody'
}

const TOO_LITTLE = 'active, but without enough data to judge'

export function shareCounts(cell: ShareCell): string[] {
  const view = shareView(cell)
  if (view === 'nobody') {
    return [cell.active > 0 ? `${peopleWord(cell.active)} ${wasWere(cell.active)} ${TOO_LITTLE}` : `Nobody sent this detail in these ${FINOPS_WINDOW_DAYS} days`]
  }
  const judged =
    view === 'figure'
      ? `${cell.showing} of ${peopleWord(cell.judged)} with enough data to judge`
      : `${peopleWord(cell.judged)} with enough data to judge, at least ${PRACTICE_MIN_JUDGED} needed`
  const unjudged = cell.active - cell.judged
  return unjudged > 0 ? [judged, `${unjudged} more ${wasWere(unjudged)} ${TOO_LITTLE}`] : [judged]
}

export interface TrendPoint {
  index: number
  week: string
  value: number
}

export function trendRuns(weeks: readonly string[], points: readonly (number | null)[]): TrendPoint[][] {
  const runs: TrendPoint[][] = []
  let current: TrendPoint[] = []
  weeks.forEach((week, index) => {
    const value = points[index] ?? null
    if (value === null) {
      current = []
      return
    }
    if (!current.length) runs.push(current)
    current.push({ index, week, value })
  })
  return runs
}

const SCALE_MEASURE: Record<PracticeUnit, CampaignMeasure> = { share: 'frontier-share', usd: 'cost-per-active-day' }

export interface TrendBox {
  width: number
  height: number
  pad: number
}

export interface TrendShape {
  lines: string[]
  dots: { x: string; y: string }[]
}

export function trendShape(weeks: readonly string[], points: readonly (number | null)[], unit: PracticeUnit, box: TrendBox): TrendShape {
  const runs = trendRuns(weeks, points)
  const scale = valueScale(SCALE_MEASURE[unit], runs.flat().map((p) => p.value))
  const at = (p: TrendPoint) => ({
    x: (box.pad + (p.index / Math.max(1, weeks.length - 1)) * (box.width - 2 * box.pad)).toFixed(1),
    y: (box.height - box.pad - ((p.value - scale.min) / (scale.max - scale.min)) * (box.height - 2 * box.pad)).toFixed(1),
  })
  const last = runs.at(-1)?.at(-1)
  const alone = runs.filter((r) => r.length === 1).flat().filter((p) => p !== last)
  return {
    lines: runs.filter((r) => r.length > 1).map((r) => r.map(at).map((c) => `${c.x},${c.y}`).join(' ')),
    dots: [...alone, ...(last ? [last] : [])].map(at),
  }
}

export function trendSummary(weeks: readonly string[], points: readonly (number | null)[], unit: PracticeUnit): string {
  const known = trendRuns(weeks, points).flat()
  const first = known[0]
  const last = known.at(-1)
  if (!first || !last) return ''
  const on = (p: TrendPoint) => `${practiceValue(unit, p.value)} on ${formatDay(p.week)}`
  if (first === last) return `Weekly trend: ${on(last)}, the only week with a figure so far.`
  const missing = weeks.length - known.length
  return `Weekly trend: from ${on(first)} to ${on(last)}.${missing > 0 ? ` No figure for ${missing} of ${weeks.length} weeks.` : ''}`
}

export function trendAbsentText(weeksPending: number): string {
  return weeksPending > 0
    ? 'No trend yet. Some weeks are still being worked out.'
    : 'No trend yet. No week so far has enough data to show.'
}

export function trendProgress(weeks: number, weeksPending: number): string {
  const done = Math.max(0, weeks - weeksPending)
  return `${done} of ${weeks} weeks of trend ${done === 1 ? 'is' : 'are'} worked out. The rest follow within hours.`
}
