import { PROBE_ERROR_REASONS, type ProbeErrorReason } from '../observability/probe-error-reason'

export const OPS_ALERT_CONDITION = {
  telemetryRead: 'telemetry-read',
  attributionStall: 'attribution-stall',
  workerFleet: 'worker-fleet',
  probeNetwork: 'probe-network',
  workerDuration: 'worker-duration',
  telemetryCap: 'telemetry-cap',
  channelTest: 'channel-test',
} as const

export function workerConditionKey(workerName: string): `worker:${string}` {
  return `worker:${workerName}`
}

export type OpsAlertConditionKey =
  | (typeof OPS_ALERT_CONDITION)[keyof typeof OPS_ALERT_CONDITION]
  | `worker:${string}`

const FIXED_CONDITION_KEYS: ReadonlySet<string> = new Set(Object.values(OPS_ALERT_CONDITION))

export function isOpsAlertConditionKey(
  key: string,
  workerNames: ReadonlySet<string>,
): key is OpsAlertConditionKey {
  if (FIXED_CONDITION_KEYS.has(key)) return true
  return key.startsWith('worker:') && workerNames.has(key.slice('worker:'.length))
}

export const OPS_ALERT_SEVERITIES = ['critical', 'warning', 'info'] as const
export type OpsAlertSeverity = (typeof OPS_ALERT_SEVERITIES)[number]

const OPS_ALERT_OWN_REASONS = [
  'probe-timeout',
  'probe-threw',
  'probe-unhealthy',
  'hosts-failing',
  'zero-write-streak',
  'source-backlog',
  'coverage-unknown-bearer-fresh',
  'workers-failing',
  'worker-failing',
  'worker-partly-failing',
  'near-dispatch-budget',
  'ingestion-near-cap',
  'items-aged',
  'manual-test',
] as const

export const OPS_ALERT_REASONS = [...OPS_ALERT_OWN_REASONS, ...PROBE_ERROR_REASONS] as const
export type OpsAlertReason = (typeof OPS_ALERT_OWN_REASONS)[number] | ProbeErrorReason

const REASON_MEMBERS: ReadonlySet<string> = new Set(OPS_ALERT_REASONS)

export function isOpsAlertReason(value: unknown): value is OpsAlertReason {
  return typeof value === 'string' && REASON_MEMBERS.has(value)
}

// why(security): the ntfy topic is public, so a notification carries only these fields; reason and correlationId are deliberately absent.
export const OPS_ALERT_PAYLOAD_ALLOWLIST = ['severity', 'condition', 'env', 'ts', 'count'] as const
export type OpsAlertPayloadField = (typeof OPS_ALERT_PAYLOAD_ALLOWLIST)[number]

export interface OpsAlertPayload {
  severity: OpsAlertSeverity
  condition: OpsAlertConditionKey
  env: string
  ts: string
  count?: number
}

export function buildNtfyPayload(input: {
  severity: OpsAlertSeverity
  condition: OpsAlertConditionKey
  env: string
  ts: Date
  count?: number
}): OpsAlertPayload {
  const payload: OpsAlertPayload = {
    severity: input.severity,
    condition: input.condition,
    env: input.env,
    ts: input.ts.toISOString(),
  }
  if (typeof input.count === 'number' && Number.isFinite(input.count)) {
    payload.count = input.count
  }
  return payload
}

export const OPS_ALERT_INBOX_CATEGORY = 'ops-alert'
