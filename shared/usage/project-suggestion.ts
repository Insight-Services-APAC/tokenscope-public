import {
  SUGGESTION_MIN_SHARE_PCT,
  SUGGESTION_MIN_TAGGED,
  SUGGESTION_WINDOW_DAYS,
  type ProjectSuggestion,
} from '../schemas/worklist'

export interface SuggestionCandidate {
  project_id: string
  project_code: string
  project_name: string
  n: number
  bookable: boolean
}

export function pickSuggestion(candidates: readonly SuggestionCandidate[]): ProjectSuggestion | null {
  const of = candidates.reduce((a, c) => a + c.n, 0)
  if (of < SUGGESTION_MIN_TAGGED) return null
  let top: SuggestionCandidate | null = null
  for (const c of candidates) {
    if (!top || c.n > top.n || (c.n === top.n && c.project_id < top.project_id)) top = c
  }
  if (!top || !top.bookable) return null
  if (top.n * 100 < SUGGESTION_MIN_SHARE_PCT * of) return null
  return { project_id: top.project_id, project_code: top.project_code, project_name: top.project_name, matched: top.n, of }
}

export function suggestionReason(s: Pick<ProjectSuggestion, 'matched' | 'of'>, kind: 'device' | 'tool-day'): string {
  return kind === 'device'
    ? `${s.matched} of your ${s.of} sessions tagged in the last ${SUGGESTION_WINDOW_DAYS} days on this device went to this project`
    : `${s.matched} of your ${s.of} provider days tagged in the last ${SUGGESTION_WINDOW_DAYS} days for this tool went to this project`
}
