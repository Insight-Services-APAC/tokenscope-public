import { defineEventHandler } from 'h3'
import { requireRole } from '../../../../auth/rbac'
import { getTelemetryReader, type ReaderHealth } from '../../../../azure/reader'
import { classifyProbeError } from '../../../../utils/redact-probe-error'
import { probeServices, resolveServices, type ServiceProbe } from '../../../../../scripts/preflight'

const PROBE_BUDGET_MS = 5000
const TCP_PROBE_TIMEOUT_MS = 4000

type TelemetryReadResult =
  | ReaderHealth
  | { ok: false; kind: 'unknown'; latencyMs: null; error: string; correlationId: string }

type BoundedOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; timedOut: boolean; error: unknown }

function budgetExceeded(ms: number): Error & { code: string } {
  return Object.assign(new Error(`probe exceeded its ${ms} ms budget`), { code: 'ETIMEDOUT' })
}

async function boundedCall<T>(fn: () => Promise<T>, ms: number): Promise<BoundedOutcome<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      fn().then((value) => ({ ok: true as const, value })),
      new Promise<BoundedOutcome<T>>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, timedOut: true, error: budgetExceeded(ms) }), ms)
      }),
    ])
  } catch (err) {
    return { ok: false, timedOut: false, error: err }
  } finally {
    clearTimeout(timer)
  }
}

function servicesUnanswered(errorClass: 'timeout' | 'other', error: string): ServiceProbe[] {
  return resolveServices(process.env).map((s) =>
    s.endpoint
      ? {
          name: s.name,
          critical: s.critical,
          status: 'unreachable',
          target: `${s.endpoint.host}:${s.endpoint.port}`,
          latencyMs: null,
          errorClass,
          error,
        }
      : { name: s.name, critical: s.critical, status: 'skipped', target: null, latencyMs: null, reason: s.reason },
  )
}

export default defineEventHandler(async (event) => {
  await requireRole(event, 'admin')

  const [servicesOutcome, telemetryOutcome] = await Promise.all([
    boundedCall(() => probeServices(process.env, TCP_PROBE_TIMEOUT_MS, TCP_PROBE_TIMEOUT_MS), PROBE_BUDGET_MS),
    boundedCall(() => getTelemetryReader().healthCheck({ timeoutMs: PROBE_BUDGET_MS }), PROBE_BUDGET_MS),
  ])

  const services: ServiceProbe[] = servicesOutcome.ok
    ? servicesOutcome.value
    : servicesUnanswered(
        servicesOutcome.timedOut ? 'timeout' : 'other',
        servicesOutcome.timedOut ? 'ETIMEDOUT' : classifyProbeError(servicesOutcome.error, 'diagnostics:services').reason,
      )

  const telemetryRead: TelemetryReadResult = telemetryOutcome.ok
    ? telemetryOutcome.value
    : (() => {
        const { reason, correlationId } = classifyProbeError(telemetryOutcome.error, 'diagnostics:telemetry-read')
        return { ok: false, kind: 'unknown', latencyMs: null, error: reason, correlationId }
      })()

  return { services, telemetryRead }
})
