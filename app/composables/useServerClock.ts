import { computed } from 'vue'
import type { FinancialCalendar, ServerClockWithFinancial } from '#shared/reports/financial-year'
import { SHARED_READ } from '../utils/render-reuse'

export function useServerClock() {
  const { data, error, refresh } = useFetch<ServerClockWithFinancial>('/api/v1/clock', {
    key: 'server-clock',
    retry: false,
    ...SHARED_READ,
  })

  const clock = computed<ServerClockWithFinancial | null>(() => data.value ?? null)
  const today = computed<string | null>(() => clock.value?.today ?? null)
  const settledThrough = computed<string | null>(() => clock.value?.settledThrough ?? null)
  const financial = computed<FinancialCalendar | null>(() => clock.value?.financial ?? null)

  return { clock, today, settledThrough, financial, error, refresh }
}
