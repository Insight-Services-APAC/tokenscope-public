import { computed } from 'vue'
import type { ServerClock } from '#shared/reports/clock'

export function useServerClock() {
  const { data, error, refresh } = useFetch<ServerClock>('/api/v1/clock', {
    key: 'server-clock',
    retry: false,
  })

  const clock = computed<ServerClock | null>(() => data.value ?? null)
  const today = computed<string | null>(() => clock.value?.today ?? null)
  const settledThrough = computed<string | null>(() => clock.value?.settledThrough ?? null)

  return { clock, today, settledThrough, error, refresh }
}
