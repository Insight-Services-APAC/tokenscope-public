import type { H3Event } from 'h3'
import { resolveServerClock, type ServerClock } from '../../shared/reports/clock'

declare module 'h3' {
  interface H3EventContext {
    serverClock?: ServerClock
  }
}

export function requestClock(event: H3Event): ServerClock {
  const existing = event.context.serverClock
  if (existing) return existing
  const clock = resolveServerClock(new Date())
  event.context.serverClock = clock
  return clock
}
