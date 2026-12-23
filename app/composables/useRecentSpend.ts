import { computed, type Ref } from 'vue'
import type { RecentUsage } from '#shared/schemas/usage'
import { SHARED_READ } from '../utils/render-reuse'

export const RECENT_SPEND_DEFAULT_WINDOW = '30'

// why(perf): Home starts this read with its own first wave and the strip joins it by key, so the server render does not wait a second wave for the strip.
export function useRecentSpend(windowKey: Ref<string>) {
  return useFetch<RecentUsage & { placeholder?: true }>('/api/v1/me/home/recent', {
    key: computed(() => `me-home-recent:${windowKey.value}`),
    query: computed(() => ({ window: windowKey.value })),
    // why(invariant): the figures before the first read are marked, so their zeros are never shown as $0.00 of spend.
    default: () => ({
      placeholder: true as const,
      window_days: Number(windowKey.value),
      total_cost_usd: '0.00',
      total_tokens: 0,
      active_days: 0,
      cost_per_active_day: null,
      series: [],
      by_model: [],
    }),
    lazy: true,
    ...SHARED_READ,
  })
}
