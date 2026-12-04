
export type AssignedFreshnessState = 'current' | 'updating' | 'behind'

export interface AssignedFreshness {
  state: AssignedFreshnessState
  as_of: string | null
}

export function assignedFreshnessChip(state: AssignedFreshnessState): string | null {
  if (state === 'updating') return 'Updating'
  if (state === 'behind') return 'Behind'
  return null
}

export type AssignedFreshnessSubject = 'assigned' | 'total' | 'project-total'

export function assignedFreshnessText(
  state: AssignedFreshnessState,
  at: string | null,
  what: AssignedFreshnessSubject,
): string {
  if (what === 'project-total') return projectTotalFreshnessText(state, at)
  const subject = what === 'total' ? 'assigned usage ' : ''
  if (state === 'behind') {
    return what === 'total'
      ? `assigned usage is behind; last updated ${at ?? 'never'}`
      : `these figures are behind; last updated ${at ?? 'never'}`
  }
  if (state === 'updating') {
    if (!at) return what === 'total' ? 'assigned usage is still being worked out' : 'still being worked out'
    return what === 'total'
      ? `a change to assigned usage is still being worked in; assigned usage as of ${at}`
      : `a change is still being worked in; as of ${at}`
  }
  return at ? `${subject}as of ${at}` : ''
}

function projectTotalFreshnessText(state: AssignedFreshnessState, at: string | null): string {
  if (state === 'behind') return `Totals are behind; last updated ${at ?? 'never'}`
  if (state === 'updating') {
    return at ? `A change is still being worked in; totals as of ${at}` : 'Totals are still being worked out'
  }
  return at ? `Totals as of ${at}` : ''
}
