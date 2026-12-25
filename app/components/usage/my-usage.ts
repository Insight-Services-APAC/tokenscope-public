import { kitUsd } from '../kit/format'
import type { CubeMove } from '#shared/usage/cube'
import { CUBE_NONE } from '#shared/usage/cube'
import { AI_TOOL_LABEL, aiToolClassOf } from '#shared/usage/me-ai-budget'
import { budgetLineSurfaceLabel } from '#shared/usage/budget-spend-lines'
import { modelDisplay } from '#shared/format/model-display'
import { monthLongWords, monthShort } from '#shared/format/month-words'
import { shiftUtcDay } from '#shared/reports/clock'
import type { ChangeSkipped, MySessionRow, ProjectBy, SessionRef } from '#shared/schemas/my-month'
import type { WorkSource } from '#shared/work/stretch'

export const ACTION = 'whitespace-nowrap rounded-lg border border-rule bg-white px-3 py-1.5 text-[13px] font-semibold text-carbon hover:bg-paper disabled:opacity-50'

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/
const DAY = /^\d{4}-(0[1-9]|1[0-2])-\d{2}$/

export type Period = { all: true } | { all: false; month: string | null }

const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)

// why(invariant): old links carried a from/to range; one month opens that month, a longer one opens every month, and a month in the future opens this one.
export function periodOf(query: Record<string, unknown>, currentMonth: string | null): Period {
  const month = text(query.month)
  const clamp = (m: string) => (currentMonth && m > currentMonth ? null : m)
  if (month === 'all') return { all: true }
  if (month && MONTH.test(month)) return { all: false, month: clamp(month) }
  const day = (k: string) => {
    const v = text(query[k])
    return v && DAY.test(v) ? v.slice(0, 7) : null
  }
  const from = day('from') ?? day('activity_from')
  const to = day('to') ?? from
  // why(invariant): only a month has the sessions list, so a link that filters it opens the last month it covers.
  if (from && to && from !== to) return query.project || query.activity_project || query.show ? { all: false, month: clamp(to) } : { all: true }
  const one = from ?? to
  return { all: false, month: one ? clamp(one) : null }
}

export function monthsBetween(first: string, last: string): string[] {
  const out: string[] = []
  for (let m = first; m <= last; m = shiftUtcDay(`${m}-01`, 32).slice(0, 7)) out.push(m)
  return out
}

export const monthName = (month: string, currentMonth: string | null): string =>
  monthLongWords(month, !!currentMonth && month.slice(0, 4) !== currentMonth.slice(0, 4))

export function ordinal(n: number): string {
  const tail = n % 100
  const end = tail >= 11 && tail <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th')
  return `${n}${end}`
}

export const dayWords = (day: string): string => `${Number(day.slice(8, 10))} ${monthLongWords(day)}`
const shortDay = (day: string): string => `${Number(day.slice(8, 10))} ${monthShort(Number(day.slice(5, 7)))}`

export function whenText(row: Pick<MySessionRow, 'first_day' | 'last_day'>): string {
  if (row.first_day === row.last_day) return shortDay(row.first_day)
  return row.first_day.slice(0, 7) === row.last_day.slice(0, 7)
    ? `${Number(row.first_day.slice(8, 10))} to ${shortDay(row.last_day)}`
    : `${shortDay(row.first_day)} to ${shortDay(row.last_day)}`
}

export const toolName = (tool: string): string => AI_TOOL_LABEL[aiToolClassOf(tool)]

export const modelNames = (models: readonly string[]): string => [...new Set(models.map((m) => modelDisplay(m).label))].join(', ')

export function toolDetail(row: MySessionRow): string {
  const surface = budgetLineSurfaceLabel(row.surface) ?? ''
  return [surface, modelNames(row.models), row.source === 'provider-day' ? 'whole day' : ''].filter(Boolean).join(', ')
}

export const rowKey = (r: SessionRef): string => `${r.source}:${r.id}`

export const rowName = (row: MySessionRow): string => `${whenText(row)} ${toolName(row.tool)}, ${kitUsd(Number(row.month_usd))}`

export const LOCKED_WORDS: Record<NonNullable<MySessionRow['locked']>, string> = {
  archived: 'That day is archived, so it cannot be changed',
  'ended-project': 'The project has ended, so it cannot be moved',
  'not-member': 'You are no longer on this project',
  'not-taggable': 'The provider reports this with no record to label',
}

export const SKIPPED_WORDS: Record<ChangeSkipped, string> = {
  archived: 'that day is archived',
  'ended-project': 'the project has ended',
  'not-member': 'you are not on that project',
  'not-yours': 'it is not your usage',
  'set-by-you-in-part': 'you set part of it yourself',
  'not-taggable': 'there is no record to label',
  'changed-since': 'it was changed again since',
}

export const PROJECT_BY_WORDS: Record<ProjectBy, string> = {
  person: 'I chose it',
  repo: 'From the repo',
  default: 'My default project',
  assignment: 'Assigned by a manager',
}

export const KIND_BY_WORDS: Record<WorkSource, string> = {
  person: 'I chose it',
  orchestrator: 'Named by the agent that ran it',
  assistant: 'Named by my assistant',
  detection: 'Labelled for me, from the branch and files',
}

export interface Label {
  key: string
  label: string
}

export interface Placing {
  project: Label | null
  kind: Label | null
}

export const placingOf = (row: MySessionRow): Placing => ({
  project: row.project ? { key: row.project.code, label: row.project.name } : null,
  kind: row.kind,
})

// why(invariant): the cube does not hold a session's own split over days and models, so the move names what the row knows about it; a session with several projects or kinds is taken from any of them.
export function cubeMove(before: MySessionRow, after: MySessionRow): CubeMove {
  const from = placingOf(before)
  const to = placingOf(after)
  const projectMoved = from.project?.key !== to.project?.key || !!before.several_projects !== !!after.several_projects
  const kindMoved = from.kind?.key !== to.kind?.key || !!before.several_kinds !== !!after.several_kinds
  return {
    usd: Number(before.month_usd),
    tool: aiToolClassOf(before.tool),
    models: before.models,
    from_day: before.first_day,
    to_day: before.last_day,
    from: {
      ...(before.several_projects ? {} : { project: from.project?.key ?? null }),
      ...(before.several_kinds ? {} : { kind: from.kind?.key ?? null }),
    },
    to: { ...(projectMoved ? { project: to.project } : {}), ...(kindMoved ? { kind: to.kind } : {}) },
  }
}

export interface SessionFilters {
  q: string
  project: string
  tool: string
  kind: string
  model: { key: string; label: string } | null
  show: 'all' | 'no-project' | 'no-kind' | 'mine'
  days: '' | '1-7' | '8-14' | '15-21' | '22-31'
  sort: 'cost' | 'newest' | 'smallest'
}

export const noFilters = (): SessionFilters => ({ q: '', project: '', tool: '', kind: '', model: null, show: 'all', days: '', sort: 'cost' })

export const isFiltered = (f: SessionFilters): boolean => !!(f.q || f.project || f.tool || f.kind || f.model || f.days || f.show !== 'all')

export function sessionsQuery(f: SessionFilters): Record<string, string> {
  const [from, to] = f.days ? f.days.split('-') : []
  return {
    ...(f.q ? { q: f.q } : {}),
    ...(f.project ? { project: f.project } : {}),
    ...(f.tool ? { tool: f.tool } : {}),
    ...(f.kind ? { kind: f.kind } : {}),
    ...(f.model ? { model: f.model.key } : {}),
    ...(f.show !== 'all' ? { show: f.show } : {}),
    ...(from && to ? { from_day: from, to_day: to } : {}),
    ...(f.sort !== 'cost' ? { sort: f.sort } : {}),
  }
}

export type CubeDimName = 'project' | 'tool' | 'model' | 'kind'

// why(invariant): the list filters on what the chart's row stands for.
export function filtersForRow(by: CubeDimName, row: Label): SessionFilters {
  const f = noFilters()
  const none = row.key === CUBE_NONE
  if (by === 'project') f.project = none ? 'none' : row.key
  else if (by === 'kind') f.kind = none ? 'none' : row.key
  else if (by === 'tool') f.tool = row.key
  else f.model = { key: row.key, label: row.label }
  return f
}
