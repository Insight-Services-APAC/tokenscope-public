import type { SuggestionsResponse } from '#shared/schemas/worklist'

export function useProjectSuggestions() {
  const { data, refresh } = useFetch<SuggestionsResponse>('/api/v1/me/sessions/suggestions', {
    default: () => ({ devices: [], tool_days: [] }),
    lazy: true,
    server: false,
  })
  return { suggestions: data, refreshSuggestions: refresh }
}
