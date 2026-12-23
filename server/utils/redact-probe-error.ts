// why(security): raw error text never reaches a response, only the server log under a correlation id.
import { randomUUID } from 'node:crypto'
import { consola } from 'consola'
import type { ProbeErrorReason } from '../../shared/observability/probe-error-reason'

export type { ProbeErrorReason } from '../../shared/observability/probe-error-reason'

export interface ClassifiedProbeError {
  reason: ProbeErrorReason
  correlationId: string
}

const DNS_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN'])
const REFUSED_CODES = new Set(['ECONNREFUSED'])
const UNREACHABLE_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'CONNECTION_CLOSED',
  'CONNECTION_ENDED',
  'CONNECTION_DESTROYED',
  'CONNECT_TIMEOUT',
])
const AUTH_DENIED_CODES = new Set(['28P01', '28000'])
const RELATION_MISSING_CODES = new Set(['42P01', '3D000'])
const STATEMENT_TIMEOUT_CODES = new Set(['57014'])

// why(provider): drizzle wraps driver errors in DrizzleQueryError with the driver error on .cause; walk the chain, depth-capped.
const MAX_CAUSE_DEPTH = 5

export function firstInCauseChain(err: unknown, field: string): string | undefined {
  let cur: unknown = err
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && cur && typeof cur === 'object'; depth++) {
    if (field in cur) {
      const c = (cur as Record<string, unknown>)[field]
      if (typeof c === 'string') return c
    }
    cur = (cur as { cause?: unknown }).cause
  }
  return undefined
}

export function codeOf(err: unknown): string | undefined {
  return firstInCauseChain(err, 'code')
}

// why(security): the database driver puts every parameter of a failed statement in its message, which can be a mail's text, an address or a bill.
export function withoutParams(message: string): string {
  return message.replace(/\nparams:[\s\S]*$/, '\nparams: <redacted>')
}

export function describeError(err: unknown): string {
  const parts: string[] = []
  let cur: unknown = err
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && cur !== undefined && cur !== null; depth++) {
    const code = typeof cur === 'object' && 'code' in cur ? (cur as { code?: unknown }).code : undefined
    parts.push(`${typeof code === 'string' ? `[${code}] ` : ''}${withoutParams(String(cur))}`)
    cur = typeof cur === 'object' ? (cur as { cause?: unknown }).cause : undefined
  }
  return parts.join(' <- caused by: ').replace(/(https?:\/\/[^\s?#]*)[?#]\S*/g, '$1?<redacted>')
}

function classify(err: unknown): ProbeErrorReason {
  const code = codeOf(err)
  if (!code) return 'unknown'
  if (DNS_CODES.has(code)) return 'dns-fail'
  if (REFUSED_CODES.has(code)) return 'connect-refused'
  if (UNREACHABLE_CODES.has(code)) return 'driver-unreachable'
  if (AUTH_DENIED_CODES.has(code)) return 'auth-denied'
  if (RELATION_MISSING_CODES.has(code)) return 'relation-missing'
  if (STATEMENT_TIMEOUT_CODES.has(code)) return 'statement-timeout'
  return 'unknown'
}

export function classifyProbeError(err: unknown, context: string): ClassifiedProbeError {
  const correlationId = randomUUID()
  consola.error(`[probe-error:${context}] ${correlationId}`, err instanceof Error ? err : String(err))
  return { reason: classify(err), correlationId }
}

export type ReadAvailability =
  | { available: true }
  | { available: false; error: ProbeErrorReason; errorCorrelationId: string }

export function readUnavailable(err: unknown, context: string): ReadAvailability {
  const { reason, correlationId } = classifyProbeError(err, context)
  return { available: false, error: reason, errorCorrelationId: correlationId }
}
