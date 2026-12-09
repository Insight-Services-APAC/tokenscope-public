import { computed, onMounted, ref, toValue, watch, type MaybeRefOrGetter } from 'vue'
import type { MyAiBudgetBody } from '#shared/usage/me-ai-budget'
import { SHARED_READ } from '../utils/render-reuse'
import { earlyFetchOption } from '../utils/early-fetch'

export function useMyAiBudget(query: MaybeRefOrGetter<Record<string, string | undefined>>) {
  const { data: caps } = useLazyFetch<{ features?: string[] } | null>('/api/v1/me/capabilities', {
    key: 'me-capabilities',
    default: () => null,
    ...SHARED_READ,
  })
  const offered = computed(() => caps.value?.features?.includes('ai-budget') === true)
  const m365On = computed(() => caps.value?.features?.includes('m365-copilot') === true)

  const { data, error, status, refresh: read } = useLazyFetch<MyAiBudgetBody | null>('/api/v1/me/ai-budget', {
    server: false,
    immediate: false,
    watch: false,
    key: 'me-ai-budget',
    query,
    default: () => null,
    $fetch: earlyFetchOption,
  })
  const mounted = ref(false)
  onMounted(() => {
    mounted.value = true
    if (offered.value) void read()
  })
  watch(offered, (on) => {
    if (on && mounted.value) void read()
  })
  watch(() => toValue(query), () => {
    if (offered.value && mounted.value) void read()
  }, { deep: true })

  const code = computed(() => (error.value as { statusCode?: number } | null)?.statusCode ?? null)
  const absent = computed(() => !offered.value || code.value === 404 || code.value === 403)
  return {
    data,
    error,
    read,
    on: computed(() => !absent.value),
    m365On,
    failed: computed(() => offered.value && error.value != null && !absent.value),
    loading: computed(() => offered.value && error.value == null && (status.value === 'pending' || status.value === 'idle') && data.value == null),
  }
}
