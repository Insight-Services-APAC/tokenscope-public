import type { PreviewFeature } from './preview-features'
import { peopleCount } from './usage/assignment-label'

export interface PreviewFeatureCopy {
  name: string
  what: string
  before?: string
}

export const PREVIEW_FEATURE_COPY: Record<PreviewFeature, PreviewFeatureCopy> = {
  'm365-copilot': {
    name: 'Microsoft 365 Copilot credits',
    what: 'Microsoft 365 Copilot usage and credits beside the other tools.',
  },
  'ai-budget': {
    name: 'Count everyone and One AI budget',
    what:
      "One switch turns on two things. Count everyone (Assignments): managers can put people's usage on a project's budget, and the usage of people who have never signed in is counted. " +
      'One AI budget: the AI budget tab in Reporting, budgets for the company, each tool and each Business Unit, the tool cards in My usage, and budget alerts.',
    before:
      'Count everyone counts the usage of people who have never signed in. Before you turn it on, tell your people, and check your own notice and works-council duties.',
  },
}

export interface PlacementCounts {
  assignments: number
  defaults: number
  people: number
}

function placedBy(c: PlacementCounts): string {
  const a = `${c.assignments.toLocaleString('en-US')} ${c.assignments === 1 ? 'assignment' : 'assignments'}`
  const d = `the default projects of ${peopleCount(c.defaults)}`
  if (c.assignments === 0) return d
  return `${c.defaults > 0 ? `${a} and ${d}` : a}, ${peopleCount(c.people)} in all`
}

export function aiBudgetSwitchEffect(on: boolean, c: PlacementCounts): string | null {
  const any = c.assignments > 0 || c.defaults > 0
  if (on) {
    return (
      'Turning this off takes usage placed by assignments and default projects off those projects, from their first day. ' +
      'Days too old to change, and usage on a project that has ended, stay where they are. ' +
      (any ? 'Figures on project and Business Unit pages can change. ' : '') +
      'Turning it on again puts it back. ' +
      (any ? `Today that is ${placedBy(c)}.` : 'Today nothing is placed that way.')
    )
  }
  if (!any) return null
  return (
    `Turning this on puts usage back on the projects named by ${placedBy(c)}. ` +
    'Figures on project and Business Unit pages can change.'
  )
}
