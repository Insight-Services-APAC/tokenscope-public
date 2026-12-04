export const PROBE_ERROR_REASONS = [
  'driver-unreachable',
  'dns-fail',
  'connect-refused',
  'auth-denied',
  'relation-missing',
  'statement-timeout',
  'roundtrip-mismatch',
  'unknown',
] as const

export type ProbeErrorReason = (typeof PROBE_ERROR_REASONS)[number]

const MEMBERS: ReadonlySet<string> = new Set(PROBE_ERROR_REASONS)

export function isProbeErrorReason(value: unknown): value is ProbeErrorReason {
  return typeof value === 'string' && MEMBERS.has(value)
}
