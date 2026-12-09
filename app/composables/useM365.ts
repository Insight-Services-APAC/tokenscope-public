import { computed, onMounted, ref, toValue, watch, type MaybeRefOrGetter, type Ref } from 'vue'
import { SHARED_READ } from '../utils/render-reuse'

export function useM365Offered() {
  const { data: caps, refresh: refreshCaps } = useLazyFetch<{ features?: string[] } | null>('/api/v1/me/capabilities', {
    key: 'me-capabilities',
    default: () => null,
    ...SHARED_READ,
  })
  const offered = computed(() => caps.value?.features?.includes('m365-copilot') === true)
  return { offered, refreshCaps }
}

export function useM365<T>(url: string, query?: MaybeRefOrGetter<Record<string, string | undefined>>, key?: string) {
  const { offered, refreshCaps } = useM365Offered()

  const { data: typedData, error, status, refresh: read } = useLazyFetch<T>(url, { server: false, query, key: key ?? `m365:${url}`, immediate: false, watch: false })
  // why(invariant): Nitro's typed-route union is too deep to read `.value` through for a non-literal URL: widen to the caller's type.
  const data = typedData as unknown as Ref<T | null | undefined>
  const mounted = ref(false)
  onMounted(() => {
    mounted.value = true
    if (offered.value) void read()
  })
  watch(offered, (on) => { if (on && mounted.value) void read() })
  const refresh = async () => {
    const wasOffered = offered.value
    await refreshCaps()
    if (wasOffered && offered.value) await read()
  }
  if (query) watch(() => toValue(query), () => { if (mounted.value) void refresh() }, { deep: true })

  const code = computed(() => (error.value as { statusCode?: number } | null)?.statusCode ?? null)
  return {
    data,
    refresh,
    absent: computed(() => !offered.value || code.value === 404 || code.value === 403),
    ready: computed(() => offered.value && status.value === 'success' && data.value != null),
    loading: computed(() => offered.value && status.value !== 'error' && code.value === null && (status.value === 'pending' || (status.value !== 'success' && data.value == null))),
    failed: computed(() => offered.value && error.value != null && code.value !== 404 && code.value !== 403),
  }
}
