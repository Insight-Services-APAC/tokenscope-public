// why(invariant): two splits of the drivers table that only the rollup can answer: the type of the project a usage row is on, and the kind of work (activity) it was tagged with.
export const SPLIT_AXES = ['project-type', 'activity'] as const
export type SplitAxis = (typeof SPLIT_AXES)[number]

export function isSplitAxis(axis: string): axis is SplitAxis {
  return (SPLIT_AXES as readonly string[]).includes(axis)
}

export const SPLIT_AXIS_LABELS: Readonly<Record<SplitAxis, string>> = {
  'project-type': 'Project type',
  activity: 'Kind of work',
}

export const NO_PROJECT_TYPE_KEY = '__null_project_type'
export const NO_PROJECT_TYPE_LABEL = 'On no project'
export const UNKNOWN_PROJECT_TYPE_KEY = '__unknown_project_type'
export const UNKNOWN_PROJECT_TYPE_LABEL = 'Project type not known'
export const NO_ACTIVITY_KEY = '__null_activity'
export const NO_ACTIVITY_LABEL = 'Not set'

export const PROJECT_TYPE_LABELS: Readonly<Record<string, string>> = {
  billable: 'Billable',
  pursuit: 'Pursuit',
  internal: 'Internal',
}

export const NO_ACTIVITY_TAGS_NOTE =
  'No usage in this period carries a kind of work. An admin defines the list under Admin, Activity tags.'

export function splitAxisGapReason(axis: SplitAxis): string {
  const what = axis === 'project-type' ? 'project type' : 'kind of work'
  return `No provider bills by ${what} and this axis does not split the bill, so these rows are attributed usage, not a cost of record.`
}

export function projectCountNote(count: number): string {
  return count === 1 ? '1 project' : `${count.toLocaleString('en-GB')} projects`
}
