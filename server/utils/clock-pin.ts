import { resolveServerClock, type ServerClock } from '../../shared/reports/clock'

export const CLOCK_PIN_COOKIE = 'ts_clock_pin'

export const CLOCK_PIN_PARAM = 'clock'
export const CLOCK_PIN_OFF = 'off'

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/

function parseIsoUtcInstant(raw: string): Date | null {
  if (!ISO_UTC.test(raw)) return null
  const at = new Date(raw)
  if (Number.isNaN(at.getTime())) return null
  if (at.toISOString().slice(0, 19) !== raw.slice(0, 19)) return null
  return at
}

export interface ClockPinInput {
  demoCapable: boolean
  query: string | undefined
  cookie: string | undefined
}

export type ClockPinVerdict =
  | { action: 'none' }
  | { action: 'clear' }
  | { action: 'pin'; clock: ServerClock; setCookie: boolean }
  | { action: 'reject'; reason: string }

export function resolveClockPin(input: ClockPinInput): ClockPinVerdict {
  if (!input.demoCapable) return { action: 'none' }

  if (input.query !== undefined) {
    const q = input.query.trim()
    if (q === CLOCK_PIN_OFF) return { action: 'clear' }
    const at = q === '' ? null : parseIsoUtcInstant(q)
    if (!at) {
      return {
        action: 'reject',
        reason: `?${CLOCK_PIN_PARAM}= must be an ISO-8601 UTC instant (2026-08-01T09:00:00Z) or "${CLOCK_PIN_OFF}"`,
      }
    }
    return { action: 'pin', clock: resolveServerClock(at), setCookie: true }
  }

  if (input.cookie === undefined) return { action: 'none' }
  const at = parseIsoUtcInstant(input.cookie.trim())
  if (!at) return { action: 'clear' }
  return { action: 'pin', clock: resolveServerClock(at), setCookie: false }
}
