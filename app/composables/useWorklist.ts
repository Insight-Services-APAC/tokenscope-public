import { computed } from 'vue'
import type { WorklistResponse } from '#shared/schemas/worklist'

// why(perf): read only once something that needs the list is on screen.
export function useWorklist() {
  const { data, refresh, error } = useFetch<WorklistResponse & { placeholder?: true }>('/api/v1/me/sessions/untagged', {
    key: 'me-worklist',
    dedupe: 'defer',
    lazy: true,
    server: false,
    // why(invariant): the list before its first read is marked, so an empty one is never taken for "nothing to tag"; a later refresh keeps the list that is there.
    default: () => ({ placeholder: true as const, sessions: [], unaccounted: [], dismissed: { sessions: [], unaccounted: [] } }),
  })
  return {
    worklist: data,
    refresh,
    error,
    loading: computed(() => data.value?.placeholder === true && !error.value),
    sessions: computed(() => (data.value?.sessions ?? []).filter((s) => !s.activity)),
    unaccounted: computed(() => data.value?.unaccounted ?? []),
    dismissed: computed(() => data.value?.dismissed ?? { sessions: [], unaccounted: [] }),
  }
}
