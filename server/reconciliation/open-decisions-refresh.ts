import { consola } from 'consola'
import { defineEventHandler, type EventHandler, type EventHandlerRequest, type H3Event } from 'h3'
import { getDb } from '../db'
import { requestClock } from '../utils/request-clock'
import { refreshOpenDecisionCount } from './org-setup-read'

let running: Promise<void> | null = null
let again: string | null = null

async function run(today: string): Promise<void> {
  try {
    await refreshOpenDecisionCount(getDb(), { today })
  } catch (err) {
    consola.warn('[org-setup] open decision count not refreshed', { error: err instanceof Error ? err.message : String(err) })
  }
  if (again) {
    const next = again
    again = null
    await run(next)
  }
}

// why(perf): the count is people-scale work, so writes that land while one refresh runs share a single follow-up refresh
export function refreshOpenDecisionCountSoon(event: H3Event): void {
  const { today } = requestClock(event)
  if (running) {
    again = today
    return
  }
  running = run(today).finally(() => {
    running = null
  })
}

const FIRST_READ_COOLDOWN_MS = 5 * 60_000
let lastFirstRead = 0

export function refreshOpenDecisionCountOnFirstRead(event: H3Event): void {
  const now = Date.now()
  if (now - lastFirstRead < FIRST_READ_COOLDOWN_MS) return
  lastFirstRead = now
  refreshOpenDecisionCountSoon(event)
}

export async function settleOpenDecisionRefresh(): Promise<void> {
  while (running) await running
}

// why(invariant): a route that writes anything loadOrgSetupDecisions reads must refresh the stored count after it commits, so the Placement badge never lags the list
export function defineDecisionWritingHandler<T extends EventHandlerRequest, R>(
  handler: (event: H3Event<T>) => Promise<R> | R,
): EventHandler<T, Promise<R>> {
  return defineEventHandler<T>(async (event) => {
    const result = await handler(event)
    refreshOpenDecisionCountSoon(event)
    return result
  }) as EventHandler<T, Promise<R>>
}
