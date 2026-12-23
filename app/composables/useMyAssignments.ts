import { computed, type Ref } from 'vue'
import { earlyFetchOption } from '../utils/early-fetch'
import { useRefreshOnVisible } from './useRefreshOnVisible'

export function useMyAssignmentsRead<T>(url: string) {
  const { data: typedData, error, status, refresh } = useLazyFetch<T>(url, {
    server: false,
    key: `me-assignments:${url}`,
    dedupe: 'defer',
    $fetch: earlyFetchOption,
  })
  // why(invariant): Nitro's typed-route union is too deep to read `.value` through for a non-literal URL: widen to the caller's type.
  const data = typedData as unknown as Ref<T | null | undefined>
  useRefreshOnVisible(refresh)
  const code = computed(() => (error.value as { statusCode?: number } | null)?.statusCode ?? null)
  return {
    data,
    error,
    refresh,
    absent: computed(() => code.value === 404 || code.value === 403),
    // why(invariant): a read repeated when the person comes back keeps what is on screen until the new answer is here.
    ready: computed(() => error.value == null && data.value != null && status.value !== 'idle'),
    failed: computed(() => error.value != null && code.value !== 404 && code.value !== 403),
  }
}
