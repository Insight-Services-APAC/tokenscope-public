import { fmtUtcDay } from '../../composables/useFormat'
import { deviceToolName } from '#shared/schemas/device-name'
import { assignmentPeriod, countsTowards } from '../assignments/assignment-copy'

export interface MyShare {
  projectId: string
  projectName: string
  pct: number
  projectEnded: boolean
}

export interface MyCoverageItem {
  id: string
  shares: MyShare[]
  by: string
  byActive?: boolean
  fromDay: string
  toDay: string | null
  viaUnit: string | null
  tools: string[] | null
}

export interface MyAssignmentsResponse {
  assignments: MyCoverageItem[]
  earliestDay: string
}

export interface MyDefault {
  tool: string
  fromDay: string
  shares: MyShare[]
}

export interface MyDefaultChoice {
  projectId: string
  projectName: string
  tools: string[] | null
}

export interface MyDefaultsResponse {
  defaults: MyDefault[]
  choices: MyDefaultChoice[]
}

function listWords(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? ''
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

export const OWN_TAG_WINS = 'Anything you tag yourself goes where you put it.'
export const UNTAGGED_GOES =
  "Usage you tag yourself, or that a repository's project file places, goes to that project. The rest is not broken down by project, because you have no default project and nobody has assigned you to one."

export function coverageUsageWords(tools: readonly string[] | null): string {
  return tools === null || tools.length === 0 ? 'AI usage' : `${listWords(tools.map(deviceToolName))} usage`
}

export function coverageSentence(a: MyCoverageItem): string {
  const period = a.toDay ? `from ${assignmentPeriod(a.fromDay, a.toDay)}` : assignmentPeriod(a.fromDay, null)
  return `${a.by} put my ${coverageUsageWords(a.tools)} on ${countsTowards(a.shares)} ${period}.`
}

export function coverageNotes(a: MyCoverageItem): string[] {
  const notes: string[] = []
  if (a.viaUnit) notes.push(`You are covered as a member of ${a.viaUnit}.`)
  const ended = a.shares.filter((s) => s.projectEnded).map((s) => s.projectName)
  if (ended.length > 0) {
    const verb = ended.length === 1 ? 'has' : 'have'
    notes.push(
      ended.length === a.shares.length
        ? `${listWords(ended)} ${verb} ended. Usage up to the end stays counted there; later usage is not broken down.`
        : `${listWords(ended)} ${verb} ended. Usage up to the end stays counted there; that part of later usage is not broken down.`,
    )
  }
  if (a.byActive === false) {
    notes.push(`${a.by} is no longer active in TokenScope. Ask an admin if this needs changing.`)
  }
  return notes
}

export function leaveConsequences(a: MyCoverageItem, earliestDay: string | null): string[] {
  const whom = a.byActive ? a.by : 'an admin'
  const floor = earliestDay ? `days before ${fmtUtcDay(earliestDay, { year: true })}, which are too old to change` : 'days too old to change'
  return [
    `Leaving takes all your usage off this assignment (${countsTowards(a.shares)}): the days already counted and the days to come.`,
    'That usage then counts where your own default project puts it. With no default it is not broken down.',
    `Two things stay as they are: usage on a budget that has ended, and ${floor}.`,
    `You cannot undo this from here. To be added back, ask ${whom} about a new assignment that names you.`,
  ]
}

export function defaultToolWords(tool: string): string {
  return tool === '*' ? 'All tools' : deviceToolName(tool)
}

export function defaultSentence(d: MyDefault): string {
  return `${countsTowards(d.shares)}, since ${fmtUtcDay(d.fromDay, { year: true })}`
}

export function defaultEndedNote(d: MyDefault): string | null {
  const ended = d.shares.filter((s) => s.projectEnded).map((s) => s.projectName)
  if (ended.length === 0) return null
  return `${listWords(ended)} ${ended.length === 1 ? 'has' : 'have'} ended, so ${ended.length === d.shares.length ? 'this default' : 'that part of it'} places nothing now. Choose another project.`
}

export function choicesForTool(choices: readonly MyDefaultChoice[], tool: string): MyDefaultChoice[] {
  if (tool === '*') return [...choices]
  return choices.filter((c) => c.tools === null || c.tools.includes(tool))
}

export interface DraftShare {
  projectId: string
  pct: number | null
}

export function draftProblem(rows: readonly DraftShare[]): string | null {
  if (rows.length === 0 || rows.some((r) => !r.projectId)) return 'Choose a project.'
  if (new Set(rows.map((r) => r.projectId)).size !== rows.length) return 'Each project may appear once.'
  if (rows.length === 1) return null
  if (rows.some((r) => r.pct === null || !Number.isInteger(r.pct) || r.pct < 1 || r.pct > 99)) {
    return 'Give each project a whole percentage between 1 and 99.'
  }
  const sum = rows.reduce((s, r) => s + (r.pct ?? 0), 0)
  return sum === 100 ? null : `The percentages add to ${sum}; they must add to 100.`
}

export function draftShares(rows: readonly DraftShare[]): Array<{ projectId: string; pct: number }> {
  return rows.length === 1
    ? [{ projectId: rows[0]!.projectId, pct: 100 }]
    : rows.map((r) => ({ projectId: r.projectId, pct: r.pct ?? 0 }))
}
