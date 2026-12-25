import { computed } from 'vue'

export type ProjectViewChoice = 'details' | 'summary'
export const DETAILS_UP_TO = 6
export const PROJECT_VIEW_OPTIONS: ReadonlyArray<{ key: ProjectViewChoice; label: string }> = [
  { key: 'details', label: 'Details' },
  { key: 'summary', label: 'Summary' },
]

// why(invariant): the choice is a cookie, one for each page, so the server renders the shape the person last chose and nothing jumps.
export function useProjectView(page: 'home' | 'projects', count: () => number) {
  const choice = useCookie<string | null>(`ts-${page}-projects`, { maxAge: 60 * 60 * 24 * 365, sameSite: 'lax', path: '/', default: () => null })
  return computed<ProjectViewChoice>({
    get: () => (choice.value === 'details' || choice.value === 'summary' ? choice.value : count() <= DETAILS_UP_TO ? 'details' : 'summary'),
    set: (v) => {
      choice.value = v
    },
  })
}
