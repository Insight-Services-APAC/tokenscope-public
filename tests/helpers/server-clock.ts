import { computed, ref, type Ref } from 'vue'
import { vi } from 'vitest'
import { resolveServerClock, type ServerClock } from '../../shared/reports/clock'
import { resolveFinancialCalendar } from '../../shared/reports/financial-year'

export interface StubbedServerClock {
  value: Ref<ServerClock | null>
  error: Ref<Error | null>
  refresh: ReturnType<typeof vi.fn>
}

export function stubServerClock(at: string | ServerClock | null = '2026-08-15T12:00:00Z', startMonth = 1): StubbedServerClock {
  const initial =
    at == null ? null : typeof at === 'string' ? resolveServerClock(new Date(at)) : at
  const value = ref<ServerClock | null>(initial)
  const error = ref<Error | null>(null)
  const refresh = vi.fn(async () => {})
  vi.stubGlobal('useServerClock', () => ({
    clock: computed(() => value.value),
    today: computed(() => value.value?.today ?? null),
    settledThrough: computed(() => value.value?.settledThrough ?? null),
    financial: computed(() => (value.value ? resolveFinancialCalendar(value.value.today, startMonth) : null)),
    error,
    refresh,
  }))
  return { value, error, refresh }
}
