
export const DISPATCH_TIMEOUT_MS = 200_000

export const REPLICA_TIMEOUT_SECONDS = 240

export const DISPATCH_NEAR_FRACTION = 0.8

export type DispatchBudgetState = 'ok' | 'near' | 'over'

export function classifyDispatchDuration(durationMs: number | null | undefined): DispatchBudgetState | null {
  if (durationMs == null || !Number.isFinite(durationMs) || durationMs < 0) return null
  if (durationMs >= DISPATCH_TIMEOUT_MS) return 'over'
  if (durationMs >= DISPATCH_TIMEOUT_MS * DISPATCH_NEAR_FRACTION) return 'near'
  return 'ok'
}

export function dispatchBudgetReason(state: DispatchBudgetState | null, durationMs: number | null): string | null {
  if (state === 'over') {
    return `ran ${fmtSeconds(durationMs)}, at or past the ${fmtSeconds(DISPATCH_TIMEOUT_MS)} dispatch budget — the cron trigger gives up and the platform reports this run as FAILED and retries it, even though the work itself finished`
  }
  if (state === 'near') {
    return `ran ${fmtSeconds(durationMs)} of the ${fmtSeconds(DISPATCH_TIMEOUT_MS)} dispatch budget — close enough that a slower run will be reported as failed and retried`
  }
  return null
}

function fmtSeconds(ms: number | null): string {
  if (ms == null) return 'unknown'
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`
}
