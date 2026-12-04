import { readonly } from 'vue'
import { useState } from '#imports'

// why(invariant): null means the server did not say how long; the window is installer-configured, so any guessed wait could send the person straight back into another refusal.
export function retryAfterSeconds(header: string | null | undefined): number | null {
  const n = Number(header)
  if (!Number.isFinite(n) || n <= 0) return null
  return Math.ceil(n)
}

export interface RateLimitNoticeState {
  waitSeconds: number | null
  waitOver: boolean
}

let waitTimer: ReturnType<typeof setTimeout> | null = null

export function useRateLimitNotice() {
  const state = useState<RateLimitNoticeState | null>('ts:rate-limit-notice', () => null)

  function show(seconds: number | null) {
    state.value = { waitSeconds: seconds, waitOver: false }
    if (waitTimer) clearTimeout(waitTimer)
    waitTimer = null
    if (seconds === null) return
    waitTimer = setTimeout(() => {
      if (state.value) state.value = { ...state.value, waitOver: true }
      waitTimer = null
    }, seconds * 1000)
  }

  function dismiss() {
    if (waitTimer) clearTimeout(waitTimer)
    waitTimer = null
    state.value = null
  }

  return { state: readonly(state), show, dismiss }
}
