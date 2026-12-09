import type { MeResponse } from '#shared/schemas/auth'
import { watch } from 'vue'
import {
  HYDRATION_HOLD_MAX_MS,
  INLINE_READS_GLOBAL,
  dropEarlyFetches,
  earlyReadsFor,
  holdUntilHydrated,
  routePath,
  startEarlyFetchesFrom,
  type InlineRead,
} from '../utils/early-fetch'

export default defineNuxtPlugin((nuxtApp) => {
  const store = window as unknown as Record<string, Record<string, InlineRead> | undefined>
  const inline = store[INLINE_READS_GLOBAL]
  store[INLINE_READS_GLOBAL] = undefined
  if (!nuxtApp.payload.serverRendered || nuxtApp.payload.error) return
  const session = useState<MeResponse | null>('ts:session')
  const signedIn = session.value?.authenticated === true
  const fetcher = $fetch as (url: string, opts?: Record<string, unknown>) => Promise<unknown>
  const path = routePath(window.location.pathname, useRuntimeConfig().app.baseURL)
  if (nuxtApp.isHydrating) {
    holdUntilHydrated(new Promise<void>((resolve) => {
      nuxtApp.hooks.hookOnce('app:suspense:resolve', () => resolve())
      nuxtApp.hooks.hookOnce('app:error', () => resolve())
      setTimeout(resolve, HYDRATION_HOLD_MAX_MS)
    }))
  }
  const caps = nuxtApp.payload.data['me-capabilities'] as { features?: string[] } | null | undefined
  startEarlyFetchesFrom(earlyReadsFor(path, signedIn, { search: window.location.search, features: caps?.features ?? [] }), inline, fetcher)
  // why(security): an early answer belongs to the person signed in when it was asked; when that changes in place (acting as someone, or stopping), none is handed on
  watch(() => session.value?.teammateId ?? null, () => dropEarlyFetches())
})
