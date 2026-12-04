import type { MeResponse } from '#shared/schemas/auth'
import { HYDRATION_HOLD_MAX_MS, earlyReadsFor, holdUntilHydrated, routePath, startEarlyFetches } from '../utils/early-fetch'

export default defineNuxtPlugin((nuxtApp) => {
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
  startEarlyFetches(earlyReadsFor(path, signedIn), fetcher)
})
