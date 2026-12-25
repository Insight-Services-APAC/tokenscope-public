import { kitFloorUsd, kitUsd } from '../kit/format'
import { fmtUtcDay } from '../../composables/useFormat'
import type { SortTab } from '../../composables/useSortMyWork'
import { shiftUtcDay } from '#shared/reports/clock'
import type { AllowanceStep } from '#shared/usage/allowance-ask'
import type { ProjectView } from './project-views'

export const MAX_SUGGESTIONS = 3
export const NO_PROJECT_MIN_USD = 1
export const NO_KIND_MIN_USD = 50

export interface StoppedToolFact {
  tool: string
  device: string
  lastDay: string | null
}

export interface SuggestionFacts {
  projects: readonly ProjectView[]
  // why(invariant): null when nothing may be said, which includes the allowance ask saying it already.
  noProject: { usd: number; sessions: number } | null
  // why(invariant): set only when the server asks; it takes the place of noProject, and the steps are the server's.
  overAllowance: { openUsd: number; allowanceUsd: number; atLeast: boolean; steps: readonly AllowanceStep[] } | null
  stopped: readonly StoppedToolFact[]
  noKindUsd: number
  waiting: number
}

export type SuggestionKey = 'over' | 'no-project' | 'stopped' | 'no-kind' | 'waiting'

export interface Suggestion {
  key: SuggestionKey
  title: string
  detail?: string
  action: string
  to?: string
  sort?: SortTab
}

const projectPage = (code: string) => `/projects/${code}`
const overBy = (p: ProjectView) => p.used - (p.part ?? 0)
const headingBy = (p: ProjectView) => (p.forecast ?? 0) - (p.part ?? 0)

function overPart(projects: readonly ProjectView[]): Suggestion | null {
  const live = projects.filter((p) => !p.ended)
  const over = live.filter((p) => p.state === 'over-part').sort((a, b) => overBy(b) - overBy(a))
  const heading = live.filter((p) => p.state === 'heading-over').sort((a, b) => headingBy(b) - headingBy(a))
  const worst = over[0] ?? heading[0]
  if (!worst) return null
  const base = { key: 'over' as const, action: 'Ask for budget', to: projectPage(worst.code) }
  if (over.length > 1) {
    return { ...base, title: `${over.length} projects are over my part`, detail: `The furthest over is ${worst.name}, by ${kitUsd(overBy(worst))}` }
  }
  if (over.length === 1) {
    return { ...base, title: `${worst.name} is ${kitUsd(overBy(worst))} over my part`, detail: `${kitUsd(worst.used)} used of ${kitUsd(worst.part!)}` }
  }
  return {
    ...base,
    title: heading.length > 1 ? `${heading.length} projects are heading over my part` : `${worst.name} is heading ${kitUsd(headingBy(worst))} over my part`,
    detail: heading.length > 1 ? `The furthest is ${worst.name}, by ${kitUsd(headingBy(worst))}` : `${kitUsd(worst.used)} used of ${kitUsd(worst.part!)}`,
  }
}

// why(invariant): a tool stops part way through the last day it sent, so its figures are whole only to the day before.
export function stoppedSentence(t: StoppedToolFact): string {
  return t.lastDay
    ? `${t.tool}'s figures run to ${fmtUtcDay(shiftUtcDay(t.lastDay, -1))}. It stopped sending from ${t.device}.`
    : `${t.tool} stopped sending. ${t.device}`
}

// why(invariant): what the button does for the first step the server sends, when there is nothing in the list to sort.
const ASK_STEP: Record<Exclude<AllowanceStep, 'tag-items'>, { action: string; to: string; detail?: string }> = {
  'copilot-default': { action: 'Choose a default', to: '/account#copilot-default-project-card' },
  'default-project': { action: 'Set a default', to: '/usage#default-project' },
  'ask-assignment': { action: 'My projects', to: '/projects', detail: "Ask a project's manager to assign my usage" },
  'bind-repo': { action: 'Tag a repo', to: '/account#tag-a-repo' },
  'ask-to-be-added': { action: 'My projects', to: '/projects', detail: 'Ask a project manager to add me' },
}

function overAllowance(ask: NonNullable<SuggestionFacts['overAllowance']>): Suggestion {
  const base = {
    key: 'no-project' as const,
    title: `${ask.atLeast ? 'At least ' : ''}${ask.atLeast ? kitFloorUsd(ask.openUsd) : kitUsd(ask.openUsd)} is on no project, ${ask.atLeast ? `at least ${kitFloorUsd(ask.openUsd - ask.allowanceUsd)}` : kitUsd(ask.openUsd - ask.allowanceUsd)} over my allowance`,
  }
  const step = ask.steps.find((s): s is Exclude<AllowanceStep, 'tag-items'> => s !== 'tag-items')
  return ask.steps.includes('tag-items') || !step ? { ...base, action: 'Sort it', sort: 'project' } : { ...base, ...ASK_STEP[step] }
}

export function pickSuggestions(f: SuggestionFacts): Suggestion[] {
  const picked: Array<Suggestion | null> = [
    overPart(f.projects),
    f.overAllowance
      ? overAllowance(f.overAllowance)
      : f.noProject && f.noProject.usd >= NO_PROJECT_MIN_USD && f.noProject.sessions > 0
      ? {
          key: 'no-project',
          title: `Put ${kitUsd(f.noProject.usd)} on a project`,
          detail: f.noProject.sessions === 1 ? '1 item has none' : `${f.noProject.sessions} items have none`,
          action: 'Sort it',
          sort: 'project',
        }
      : null,
    f.stopped.length
      ? {
          key: 'stopped',
          title: f.stopped.length === 1 ? `${f.stopped[0]!.tool} stopped sending` : `${f.stopped.length} tools stopped sending`,
          detail: f.stopped.map(stoppedSentence).join(' '),
          action: 'Fix it',
          to: '/account#your-devices',
        }
      : null,
    f.noKindUsd >= NO_KIND_MIN_USD
      ? {
          key: 'no-kind',
          title: `Say what ${kitUsd(f.noKindUsd)} was for`,
          detail: 'It has no kind of work, so nobody can see what it bought',
          action: 'Label it',
          sort: 'kind',
        }
      : null,
    f.waiting > 0
      ? {
          key: 'waiting',
          title: f.waiting === 1 ? 'One thing is waiting in my inbox' : `${f.waiting} things are waiting in my inbox`,
          detail: 'Asks and alerts that have not been read',
          action: 'Review',
          to: '/inbox',
        }
      : null,
  ]
  return picked.filter((s): s is Suggestion => s !== null).slice(0, MAX_SUGGESTIONS)
}
