import { computed, ref } from 'vue'
import { vi } from 'vitest'

type Fetcher = (url: string, opts?: { query?: Record<string, unknown> }) => Promise<unknown>

export function stubUseFetchViaFetch(): void {
  vi.stubGlobal('useFetch', (url: string, opts?: { query?: Record<string, unknown>; immediate?: boolean }) => {
    const data = ref<unknown>(undefined)
    const error = ref<unknown>(null)
    const status = ref<'idle' | 'pending' | 'success' | 'error'>(opts?.immediate === false ? 'idle' : 'pending')
    const run = async () => {
      status.value = 'pending'
      try {
        data.value = await (globalThis as unknown as { $fetch: Fetcher }).$fetch(url, { query: opts?.query })
        error.value = null
        status.value = 'success'
      } catch (e) {
        error.value = e
        status.value = 'error'
      }
    }
    if (opts?.immediate !== false) void run()
    return { data, error, status, pending: computed(() => status.value === 'pending'), refresh: run, execute: run }
  })
}
