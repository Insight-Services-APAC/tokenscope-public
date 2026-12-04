import { computed, type Ref } from 'vue'
import { earlyFetchOption } from '../utils/early-fetch'

export function useMyAssignmentsRead<T>(url: string) {
  const { data: typedData, error, status, refresh } = useLazyFetch<T>(url, {
    server: false,
    key: `me-assignments:${url}`,
    dedupe: 'defer',
    $fetch: earlyFetchOption,
  })
  // why(invariant): Nitro's typed-route union is too deep to read `.value` through for a non-literal URL: widen to the caller's type.
  const data = typedData as unknown as Ref<T | null | undefined>
  const code = computed(() => (error.value as { statusCode?: number } | null)?.statusCode ?? null)
  return {
    data,
    error,
    refresh,
    absent: computed(() => code.value === 404 || code.value === 403),
    ready: computed(() => status.value === 'success' && data.value != null),
    failed: computed(() => error.value != null && code.value !== 404 && code.value !== 403),
  }
}
