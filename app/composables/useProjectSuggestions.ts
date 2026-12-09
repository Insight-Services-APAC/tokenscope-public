import type { SuggestionsResponse } from '#shared/schemas/worklist'
import { earlyFetchOption } from '../utils/early-fetch'

// why(perf): the slowest read on Home and My usage (about 0.4 s on the server); in the server render it held back the first byte, so it starts in the browser before hydration instead, beside the page's other early reads.
export function useProjectSuggestions() {
  const { data, refresh } = useFetch<SuggestionsResponse>('/api/v1/me/sessions/suggestions', {
    key: 'me-suggestions',
    default: () => ({ devices: [], tool_days: [] }),
    lazy: true,
    server: false,
    $fetch: earlyFetchOption,
  })
  return { suggestions: data, refreshSuggestions: refresh }
}
