import { previewSwitches } from '../db/preview-features'
import { workerVisible } from './registry-visibility'
import { createHash } from 'node:crypto'
import { consola } from 'consola'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../drizzle/schema'
import {
  OPS_ALERT_CONDITION,
  buildNtfyPayload,
  isOpsAlertConditionKey,
  workerConditionKey,
  type OpsAlertConditionKey,
  type OpsAlertReason,
  type OpsAlertSeverity,
} from '../../shared/ops-alert/conditions'
import { partlyFailedSql } from '../reconciliation/run-warnings'
import { isProbeErrorReason } from '../../shared/observability/probe-error-reason'
import { decideAttributionStall } from '../usage/attribution-stall'
import { DISPATCH_TIMEOUT_MS, classifyDispatchDuration } from '../../shared/workers/dispatch-budget'
import { isWorkerScheduled } from '../../shared/workers/unscheduled'
import {
  opsAlertNtfyUrl,
  sendOpsNotification,
  type OpsNotifyFn,
} from '../observability/ops-notify'
import { currentServerDeployEnv } from '../../shared/env/deploy-env'
import { getTelemetryReader, type IngestionLast24h, type ReaderHealth } from '../azure/reader'
import { runNetworkCheck, type NetCheckReport } from '../azure/network-check'
import { loadReaderRuns, loadLastFleetEmitMs, type ReaderRun } from './read-path-health'
import { reportCondition, clearCondition } from '../alerts'
import { recordAuditEvent } from '../db/audit'

type Db = PostgresJsDatabase<typeof schema>

const OPS_ALERT_WORKER = 'ops-alert'
const KV_MOUNT = 'ops-alert'

const DEFAULT_PROBE_TIMEOUT_MS = 5_000
// why(perf): the telemetry read's budget must stay outside the container-app cold-start tail, or a healthy system pages
const TELEMETRY_PROBE_TIMEOUT_MS = 20_000
const DEFAULT_TOTAL_DEADLINE_MS = 60_000
const NETWORK_SWEEP_BUDGET_MS = 30_000
const NETWORK_SWEEP_CONCURRENCY = 4

const DEFAULT_STALL_MINUTES = 90
const DEFAULT_FLEET_THRESHOLD = 4
const DEFAULT_REMIND_HOURS = 6

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

// why(perf): the lookback is capped at 8 days and served by the started_at index
export const FLEET_LOOKBACK_MS = 8 * DAY_MS
export const WEDGED_RUNNING_MS = 2 * DISPATCH_TIMEOUT_MS
const FLEET_RUNS_PER_WORKER = 12
const STALL_RUN_LOAD = 40
export const MAX_NOTIFY_PER_TICK = 10

function intFromEnv(name: string, fallback: number): number {
  const raw = Number(process.env[name])
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback
}

export function cronIntervalMs(cron: string): number | null {
  const fields = cron.trim().split(/\s+/)
  if (fields.length !== 5) return null
  const [minF, hourF, domF, monF, dowF] = fields as [string, string, string, string, string]
  const coarserAllWild = domF === '*' && monF === '*' && dowF === '*'

  if (hourF === '*' && coarserAllWild) {
    if (minF === '*') return MINUTE_MS
    const step = /^\*\/(\d+)$/.exec(minF)
    if (step) return Number(step[1]) > 0 ? Number(step[1]) * MINUTE_MS : null
    if (/^\d+(,\d+)*$/.test(minF)) {
      const mins = [...new Set(minF.split(',').map(Number))].sort((a, b) => a - b)
      if (mins.some((m) => m > 59)) return null
      if (mins.length === 1) return HOUR_MS
      let maxGap = 60 - mins[mins.length - 1]! + mins[0]!
      for (let i = 1; i < mins.length; i++) maxGap = Math.max(maxGap, mins[i]! - mins[i - 1]!)
      return maxGap * MINUTE_MS
    }
    return null
  }

  if (!/^\d+$/.test(minF)) return null
  if (coarserAllWild) {
    const step = /^\*\/(\d+)$/.exec(hourF)
    if (step) return Number(step[1]) > 0 ? Number(step[1]) * HOUR_MS : null
    if (/^\d+$/.test(hourF)) return DAY_MS
    return null
  }
  if (!/^\d+$/.test(hourF) || monF !== '*') return null
  if (domF === '*' && /^\d+$/.test(dowF)) return 7 * DAY_MS
  if (/^\d+$/.test(domF) && dowF === '*') return 31 * DAY_MS
  return null
}

export function workerDeadlineMs(recommendedCron: string): number | null {
  const interval = cronIntervalMs(recommendedCron)
  return interval === null ? null : Math.max(3 * interval, HOUR_MS)
}

// why(invariant): the stored status of such a run stays 'success'; only this evaluator reads it as a failure of part of the work.
export const PARTLY_FAILED = 'partly-failed'

export interface FleetRun {
  status: string
  startedAtMs: number
}

export function isWorkerFailing(input: {
  runs: FleetRun[]
  lastSuccessMs: number | null
  deadlineMs: number | null
  nowMs: number
}): { failing: boolean; streak: number } {
  let streak = 0
  for (const r of input.runs) {
    if (r.status === 'failure' || r.status === PARTLY_FAILED) {
      streak += 1
      continue
    }
    if (r.status === 'running') {
      if (input.nowMs - r.startedAtMs > WEDGED_RUNNING_MS) {
        streak += 1
        continue
      }
      continue
    }
    break
  }
  const deadlineMissed =
    input.deadlineMs !== null &&
    input.deadlineMs <= FLEET_LOOKBACK_MS &&
    (input.lastSuccessMs === null || input.nowMs - input.lastSuccessMs > input.deadlineMs)
  return { failing: streak >= 2 && deadlineMissed, streak }
}

// why(invariant): a run still inside its time says nothing yet; one past it is wedged, a failure of the whole worker, whatever the run before it was.
export function latestRunPartlyFailed(runs: FleetRun[], nowMs: number): boolean {
  const latest = runs.find((r) => r.status !== 'running' || nowMs - r.startedAtMs > WEDGED_RUNNING_MS)
  return latest?.status === PARTLY_FAILED
}

export const DURATION_RUNS_PER_WORKER = 2

export function isWorkerNearDispatchBudget(durationsMs: ReadonlyArray<number | null>): boolean {
  const states = durationsMs
    .map((d) => classifyDispatchDuration(d))
    .filter((s) => s !== null)
    .slice(0, DURATION_RUNS_PER_WORKER)
  return states.length === DURATION_RUNS_PER_WORKER && states.every((s) => s === 'near' || s === 'over')
}

export const TELEMETRY_CAP_FRACTION = 0.8
const MB_PER_GB = 1000

export function telemetryDailyCapGbFromEnv(raw: string | undefined = process.env.TELEMETRY_DAILY_CAP_GB): number | null {
  if (raw === undefined || raw.trim() === '') return null
  const gb = Number(raw)
  return Number.isFinite(gb) && gb > 0 ? gb : null
}

export function decideTelemetryCap(
  reading: { megabytes: number | null } | null,
  capGb: number | null,
): { verdict: 'hold'; percentOfCap: number } | { verdict: 'clear' } | { verdict: 'indeterminate' } {
  if (capGb === null || !(capGb > 0)) return { verdict: 'indeterminate' }
  const mb = reading?.megabytes
  if (typeof mb !== 'number' || !Number.isFinite(mb) || mb < 0) return { verdict: 'indeterminate' }
  const capMb = capGb * MB_PER_GB
  if (mb >= capMb * TELEMETRY_CAP_FRACTION) return { verdict: 'hold', percentOfCap: Math.floor((mb / capMb) * 100) }
  return { verdict: 'clear' }
}

export interface ConditionState {
  severity: 'critical' | 'warning'
  activeRuns: number
  delivered: boolean
  channelDelivered?: boolean
  lastSentAtMs: number | null
  clearRuns: number
  reason?: OpsAlertReason
}

export interface ConditionObservation {
  severity: 'critical' | 'warning'
  reason: OpsAlertReason
  count?: number
  correlationId?: string
}

export type ConditionAction =
  | { type: 'none' }
  | { type: 'persist'; state: ConditionState }
  | { type: 'delete-silent' }
  | { type: 'send'; kind: 'alert' | 'reminder'; transition: string; state: ConditionState }
  | { type: 'send-recovery'; transition: string }

export function decideConditionAction(
  prior: ConditionState | null,
  obs: ConditionObservation | null,
  nowMs: number,
  remindMs: number,
): ConditionAction {
  if (obs) {
    const next: ConditionState = {
      severity: obs.severity,
      activeRuns: prior !== null && prior.severity === obs.severity ? prior.activeRuns + 1 : 1,
      delivered: prior?.delivered ?? false,
      ...(prior !== null && prior.delivered ? { channelDelivered: channelWasDelivered(prior) } : {}),
      lastSentAtMs: prior?.lastSentAtMs ?? null,
      clearRuns: 0,
      reason: obs.reason,
    }
    const transition = `${prior?.severity ?? 'none'}→${obs.severity}`
    if (!next.delivered) {
      const damped = next.activeRuns < 2
      if (damped) return { type: 'persist', state: next }
      return { type: 'send', kind: 'alert', transition, state: next }
    }
    const escalated = prior !== null && prior.severity === 'warning' && obs.severity === 'critical'
    if (escalated) return { type: 'send', kind: 'alert', transition, state: next }
    if (next.lastSentAtMs !== null && nowMs - next.lastSentAtMs >= remindMs) {
      return { type: 'send', kind: 'reminder', transition: `${obs.severity}→${obs.severity}`, state: next }
    }
    return { type: 'persist', state: next }
  }

  if (!prior) return { type: 'none' }
  if (!prior.delivered) return { type: 'delete-silent' }
  if (prior.clearRuns < 1) {
    return { type: 'persist', state: { ...prior, activeRuns: 0, clearRuns: prior.clearRuns + 1 } }
  }
  return { type: 'send-recovery', transition: `${prior.severity}→recovered` }
}

export function channelWasDelivered(state: ConditionState): boolean {
  return state.channelDelivered ?? state.severity === 'critical'
}

type BoundedOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; timedOut: boolean; errorName?: string }

async function boundedCall<T>(fn: () => Promise<T>, ms: number): Promise<BoundedOutcome<T>> {
  if (ms <= 0) return { ok: false, timedOut: true }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      fn().then((value) => ({ ok: true as const, value })),
      new Promise<BoundedOutcome<T>>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, timedOut: true }), ms)
      }),
    ])
  } catch (err) {
    return { ok: false, timedOut: false, errorName: err instanceof Error ? err.name : 'Error' }
  } finally {
    clearTimeout(timer)
  }
}

export function isConditionState(v: unknown): v is ConditionState {
  if (typeof v !== 'object' || v === null) return false
  const o = v as Record<string, unknown>
  return (
    (o.severity === 'critical' || o.severity === 'warning') &&
    typeof o.activeRuns === 'number' && Number.isInteger(o.activeRuns) && o.activeRuns >= 0 &&
    typeof o.delivered === 'boolean' &&
    (o.channelDelivered === undefined || typeof o.channelDelivered === 'boolean') &&
    (o.lastSentAtMs === null || (typeof o.lastSentAtMs === 'number' && Number.isFinite(o.lastSentAtMs))) &&
    typeof o.clearRuns === 'number' && Number.isInteger(o.clearRuns) && o.clearRuns >= 0 &&
    (o.reason === undefined || typeof o.reason === 'string')
  )
}

export async function loadStates(
  db: Db,
  isValidKey: (key: string) => boolean,
): Promise<Map<string, ConditionState>> {
  const rows = await db.execute<{ key: string; value: string }>(sql`
    SELECT key, value FROM kv_store WHERE mount = ${KV_MOUNT}
  `)
  const out = new Map<string, ConditionState>()
  for (const r of rows) {
    let parsed: unknown
    try {
      parsed = JSON.parse(r.value)
    } catch {
      parsed = undefined
    }
    if (!isValidKey(r.key) || !isConditionState(parsed)) {
      // why(security): never log a persisted key verbatim; a corrupted key could carry the topic URL, which is the credential
      const digest = createHash('sha256').update(r.key).digest('hex').slice(0, 12)
      consola.error(
        `[${OPS_ALERT_WORKER}] dropping invalid persisted state row len=${r.key.length} sha256=${digest}`,
      )
      await deleteState(db, r.key).catch(() => undefined)
      continue
    }
    out.set(r.key, parsed)
  }
  return out
}

async function saveState(db: Db, key: string, state: ConditionState): Promise<void> {
  const value = JSON.stringify(state)
  await db.execute(sql`
    INSERT INTO kv_store (mount, key, value, expires_at, updated_at)
    VALUES (${KV_MOUNT}, ${key}, ${value}, NULL, now())
    ON CONFLICT (mount, key) DO UPDATE
      SET value = EXCLUDED.value, expires_at = NULL, updated_at = now()
  `)
}

async function deleteState(db: Db, key: string): Promise<void> {
  await db.execute(sql`DELETE FROM kv_store WHERE mount = ${KV_MOUNT} AND key = ${key}`)
}

async function upsertConditionInbox(
  db: Db,
  key: OpsAlertConditionKey,
  severity: 'critical' | 'warning',
  count: number | undefined,
  now: Date,
  kind: 'alert' | 'reminder',
  diagnosis: { reason?: OpsAlertReason; correlationId?: string },
): Promise<'created' | 'updated'> {
  const reported = await reportCondition(
    db,
    'ops-alert',
    { key: `ops:${key}` },
    {
      line: `TokenScope ops alert: ${key} is ${severity}`,
      condition: key,
      severity,
      ...(count !== undefined ? { count } : {}),
      reason: diagnosis.reason,
      correlation_id: diagnosis.correlationId ?? null,
      last_evaluated_at: now.toISOString(),
      ...(kind === 'reminder' ? { last_reminded_at: now.toISOString() } : {}),
      hint: 'Start at Admin → Diagnostics; the wiki triage ladder names the per-condition playbook.',
    },
    { mergeFacts: true },
  )
  return reported.opened ? 'created' : 'updated'
}

async function resolveConditionInbox(db: Db, key: string, _now: Date): Promise<number> {
  return clearCondition(db, 'ops-alert', `ops:${key}`)
}

type OpsAuditEvent =
  | 'ops-alert-delivered'
  | 'ops-alert-failed'
  | 'ops-alert-reminded'
  | 'ops-alert-recovered'
  | 'ops-alert-suppressed'

async function auditOpsAlert(
  db: Db,
  eventType: OpsAuditEvent,
  condition: string,
  transition: string,
  httpStatus: number | null,
  destinationClass: 'ntfy' | 'none',
): Promise<void> {
  await recordAuditEvent(db, {
    eventType,
    actorSystem: OPS_ALERT_WORKER,
    subjectKind: 'ops-alert-condition',
    // why(security): audit carries key, transition, destination class and status only, never the channel URL or a payload body
    payload: { condition, transition, destinationClass, httpStatus },
  })
}

export interface OpsAlertThresholds {
  stallMinutes: number
  fleetThreshold: number
  remindHours: number
}

export interface OpsAlertOpts {
  now?: Date
  notify?: OpsNotifyFn
  ntfyUrl?: string
  envTag?: string
  probes?: {
    telemetryRead?: () => Promise<ReaderHealth>
    network?: () => Promise<NetCheckReport>
    telemetryIngestion?: () => Promise<IngestionLast24h>
  }
  telemetryDailyCapGb?: number | null
  probeTimeoutMs?: number
  telemetryProbeTimeoutMs?: number
  totalDeadlineMs?: number
  thresholds?: Partial<OpsAlertThresholds>
  workers?: ReadonlyArray<{ name: string; recommendedCron: string }>
  stallLoaders?: {
    readerRuns?: () => Promise<ReaderRun[]>
    lastFleetEmitMs?: () => Promise<number | null>
  }
  durationEvaluator?: () => Promise<string[]>
}

export interface OpsAlertRunResult {
  pushChannel: boolean
  conditions: Record<
    string,
    { severity: OpsAlertSeverity; reason: OpsAlertReason; count?: number; correlationId?: string }
  >
  indeterminate: string[]
  telemetryIngestion: { megabytesLast24h: number | null; capGb: number | null }
  sent: number
  reminders: number
  recoveries: number
  sendFailures: number
  suppressed: number
  keyErrors: number
  notifyDeferred: number
  inboxCreated: number
  inboxUpdated: number
  inboxResolved: number
  statesPersisted: number
  statesDeleted: number
  durationMs: number
}

function laneOf(
  key: string,
): 'telemetry' | 'network' | 'stall' | 'fleet' | 'duration' | 'telemetry-cap' | 'other' {
  if (key === OPS_ALERT_CONDITION.telemetryRead) return 'telemetry'
  if (key === OPS_ALERT_CONDITION.probeNetwork) return 'network'
  if (key === OPS_ALERT_CONDITION.attributionStall) return 'stall'
  if (key === OPS_ALERT_CONDITION.workerDuration) return 'duration'
  if (key === OPS_ALERT_CONDITION.workerFleet || key.startsWith('worker:')) return 'fleet'
  if (key === OPS_ALERT_CONDITION.telemetryCap) return 'telemetry-cap'
  return 'other'
}

const FAILING_NET_VERDICTS: ReadonlySet<string> = new Set([
  'dns-public-zone-not-linked',
  'unreachable',
  'dns-fail',
])

function probeFailureReason(
  outcome: { ok: false; timedOut: boolean } | { ok: true; value: { ok: boolean; error?: string; correlationId?: string } },
): { reason: OpsAlertReason; correlationId?: string } {
  if (!outcome.ok) return { reason: outcome.timedOut ? 'probe-timeout' : 'probe-threw' }
  const { error, correlationId } = outcome.value
  const reason: OpsAlertReason = isProbeErrorReason(error) ? error : 'probe-unhealthy'
  return { reason, ...(correlationId !== undefined ? { correlationId } : {}) }
}

export async function runOpsAlert(db: Db, opts: OpsAlertOpts = {}): Promise<OpsAlertRunResult> {
  const startedMono = Date.now()
  const now = opts.now ?? new Date()
  const nowMs = now.getTime()

  const result: OpsAlertRunResult = {
    pushChannel: false,
    conditions: {},
    indeterminate: [],
    telemetryIngestion: { megabytesLast24h: null, capGb: null },
    sent: 0,
    reminders: 0,
    recoveries: 0,
    sendFailures: 0,
    suppressed: 0,
    keyErrors: 0,
    notifyDeferred: 0,
    inboxCreated: 0,
    inboxUpdated: 0,
    inboxResolved: 0,
    statesPersisted: 0,
    statesDeleted: 0,
    durationMs: 0,
  }

  const ntfyUrl = (opts.ntfyUrl ?? opsAlertNtfyUrl()).trim()
  const pushChannel = ntfyUrl !== ''
  result.pushChannel = pushChannel

  const probeTimeoutMs = opts.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const telemetryProbeTimeoutMs = opts.telemetryProbeTimeoutMs ?? TELEMETRY_PROBE_TIMEOUT_MS
  const totalDeadlineMs = opts.totalDeadlineMs ?? DEFAULT_TOTAL_DEADLINE_MS
  const remaining = () => totalDeadlineMs - (Date.now() - startedMono)
  const budget = (wanted: number) => Math.min(wanted, remaining())

  const thresholds: OpsAlertThresholds = {
    stallMinutes: opts.thresholds?.stallMinutes ?? intFromEnv('OPS_ALERT_STALL_MINUTES', DEFAULT_STALL_MINUTES),
    fleetThreshold: opts.thresholds?.fleetThreshold ?? intFromEnv('OPS_ALERT_FLEET_THRESHOLD', DEFAULT_FLEET_THRESHOLD),
    remindHours: opts.thresholds?.remindHours ?? intFromEnv('OPS_ALERT_REMIND_HOURS', DEFAULT_REMIND_HOURS),
  }
  const remindMs = thresholds.remindHours * HOUR_MS

  const envTag = opts.envTag ?? currentServerDeployEnv()
  const notify: OpsNotifyFn =
    opts.notify ?? ((payload, kind) => sendOpsNotification(payload, kind, { url: ntfyUrl, timeoutMs: probeTimeoutMs }))

  const observations = new Map<OpsAlertConditionKey, ConditionObservation>()

  const telemetryProbe =
    opts.probes?.telemetryRead ?? (() => getTelemetryReader().healthCheck({ timeoutMs: telemetryProbeTimeoutMs }))
  const networkProbe =
    opts.probes?.network ??
    (() => runNetworkCheck(process.env, { concurrency: NETWORK_SWEEP_CONCURRENCY, tcpTimeoutMs: probeTimeoutMs }))
  const ingestionProbe =
    opts.probes?.telemetryIngestion ??
    (() => getTelemetryReader().billableIngestionLast24h({ timeoutMs: telemetryProbeTimeoutMs }))

  const [telemetry, network, ingestion] = await Promise.all([
    boundedCall(telemetryProbe, budget(telemetryProbeTimeoutMs)),
    boundedCall(networkProbe, budget(NETWORK_SWEEP_BUDGET_MS)),
    boundedCall(ingestionProbe, budget(telemetryProbeTimeoutMs)),
  ])

  if (!telemetry.ok || !telemetry.value.ok) {
    observations.set(OPS_ALERT_CONDITION.telemetryRead, {
      severity: 'critical',
      ...probeFailureReason(telemetry),
    })
  }
  if (!network.ok) {
    observations.set(OPS_ALERT_CONDITION.probeNetwork, {
      severity: 'critical',
      reason: network.timedOut ? 'probe-timeout' : 'probe-threw',
    })
  } else {
    const failing = network.value.records.filter(
      (r) => (r.expectPrivate || r.category === 'data-plane') && FAILING_NET_VERDICTS.has(r.verdict),
    )
    if (failing.length > 0) {
      observations.set(OPS_ALERT_CONDITION.probeNetwork, {
        severity: 'critical',
        reason: 'hosts-failing',
        count: failing.length,
      })
    }
  }

  const capGb = opts.telemetryDailyCapGb !== undefined ? opts.telemetryDailyCapGb : telemetryDailyCapGbFromEnv()
  const cap = decideTelemetryCap(ingestion.ok ? ingestion.value : null, capGb)
  result.telemetryIngestion = {
    megabytesLast24h: ingestion.ok ? ingestion.value.megabytes : null,
    capGb,
  }
  if (cap.verdict === 'hold') {
    observations.set(OPS_ALERT_CONDITION.telemetryCap, {
      severity: 'critical',
      reason: 'ingestion-near-cap',
      count: cap.percentOfCap,
    })
  } else if (cap.verdict === 'indeterminate') {
    result.indeterminate.push('telemetry-cap')
  }

  const loadRuns = opts.stallLoaders?.readerRuns ?? (() => loadReaderRuns(db, STALL_RUN_LOAD))
  const loadEmit = opts.stallLoaders?.lastFleetEmitMs ?? (() => loadLastFleetEmitMs(db))

  const registryMod = opts.workers ? null : await import('./registry')
  const allWorkers = opts.workers ?? registryMod!.WORKERS
  const validWorkerNames: ReadonlySet<string> = new Set(
    opts.workers ? opts.workers.map((w) => w.name) : registryMod!.listWorkerNames(),
  )
  const switches = await previewSwitches(db)
  const fleetWorkers = allWorkers.filter(
    (w) => w.name !== OPS_ALERT_WORKER && isWorkerScheduled(w.name) && workerVisible(w, switches),
  )
  const durationEvaluator = opts.durationEvaluator ?? (() => evaluateDurations(db, fleetWorkers, nowMs))

  const [stall, fleet, duration] = await Promise.all([
    boundedCall(async () => {
      const runs = await loadRuns()
      const lastFleetEmitMs = await loadEmit()
      return decideAttributionStall({ runs, lastFleetEmitMs, nowMs, stallMinutes: thresholds.stallMinutes })
    }, budget(probeTimeoutMs)),
    boundedCall(() => evaluateFleet(db, fleetWorkers, nowMs), budget(probeTimeoutMs)),
    boundedCall(durationEvaluator, budget(probeTimeoutMs)),
  ])
  if (stall.ok) {
    if (stall.value !== null) {
      observations.set(OPS_ALERT_CONDITION.attributionStall, {
        severity: 'critical',
        reason: stall.value.basis,
        count: stall.value.zeroRuns,
      })
    }
  } else {
    result.indeterminate.push('stall')
  }

  if (duration.ok) {
    if (duration.value.length > 0) {
      observations.set(OPS_ALERT_CONDITION.workerDuration, {
        severity: 'warning',
        reason: 'near-dispatch-budget',
        count: duration.value.length,
      })
    }
  } else {
    result.indeterminate.push('duration')
  }

  if (fleet.ok) {
    for (const f of fleet.value) {
      observations.set(workerConditionKey(f.name), {
        severity: 'warning',
        reason: f.partly ? 'worker-partly-failing' : 'worker-failing',
        count: f.streak,
      })
    }
    const down = fleet.value.filter((f) => !f.partly).length
    if (down >= thresholds.fleetThreshold) {
      observations.set(OPS_ALERT_CONDITION.workerFleet, {
        severity: 'critical',
        reason: 'workers-failing',
        count: down,
      })
    }
  } else {
    result.indeterminate.push('fleet')
  }


  for (const [key, obs] of observations) {
    result.conditions[key] = {
      severity: obs.severity,
      reason: obs.reason,
      ...(obs.count !== undefined ? { count: obs.count } : {}),
      ...(obs.correlationId !== undefined ? { correlationId: obs.correlationId } : {}),
    }
  }

  const states = await loadStates(db, (key) => isOpsAlertConditionKey(key, validWorkerNames))
  for (const w of allWorkers) {
    if (!workerVisible(w, switches)) states.delete(`worker:${w.name}`)
  }
  const indeterminateLanes = new Set(result.indeterminate)
  const keys = new Set<string>([...observations.keys(), ...states.keys()])

  const severityRank = (key: string): number => {
    const sev = observations.get(key as OpsAlertConditionKey)?.severity
    return sev === 'critical' ? 0 : sev === 'warning' ? 1 : 2
  }
  const orderedKeys = [...keys].sort((a, b) => severityRank(a) - severityRank(b))

  const destination = pushChannel ? 'ntfy' : 'none'
  let notifyAttempts = 0
  const notifyBudgetSpent = () => notifyAttempts >= MAX_NOTIFY_PER_TICK

  for (const key of orderedKeys) {
    if (indeterminateLanes.has(laneOf(key))) continue
    try {
      const prior = states.get(key) ?? null
      const obs = observations.get(key as OpsAlertConditionKey) ?? null
      const action = decideConditionAction(prior, obs, nowMs, remindMs)

      switch (action.type) {
        case 'none':
          break
        case 'persist':
          // why(invariant): the inbox item says why, so a new cause under an alert already raised is written there at once; it pages nobody.
          if (obs && prior?.delivered && prior.reason !== obs.reason) {
            await upsertConditionInbox(db, key as OpsAlertConditionKey, obs.severity, obs.count, now, 'alert', { reason: obs.reason, correlationId: obs.correlationId })
            result.inboxUpdated += 1
          }
          await saveState(db, key, action.state)
          result.statesPersisted += 1
          break
        case 'delete-silent': {
          await deleteState(db, key)
          result.statesDeleted += 1
          result.inboxResolved += await resolveConditionInbox(db, key, now)
          break
        }
        case 'send': {
          const pages = pushChannel && action.state.severity === 'critical'
          if (pages && notifyBudgetSpent()) {
            result.notifyDeferred += 1
            break
          }
          if (pages) notifyAttempts += 1
          const state = action.state
          const payload = buildNtfyPayload({
            severity: state.severity,
            condition: key as OpsAlertConditionKey,
            env: envTag,
            ts: now,
            count: obs?.count,
          })
          const sendResult = pages ? await notify(payload, action.kind) : null
          if (!pages) {
            state.delivered = true
            state.lastSentAtMs = nowMs
            state.channelDelivered = state.channelDelivered === true
            result.suppressed += 1
          } else if (sendResult!.delivered) {
            state.delivered = true
            state.channelDelivered = true
            state.lastSentAtMs = nowMs
            if (action.kind === 'reminder') result.reminders += 1
            else result.sent += 1
          } else {
            result.sendFailures += 1
            if (prior && prior.delivered && prior.severity !== state.severity) {
              state.severity = prior.severity
            }
          }
          await saveState(db, key, state)
          result.statesPersisted += 1
          try {
            await auditOpsAlert(
              db,
              !pages
                ? 'ops-alert-suppressed'
                : sendResult!.delivered
                  ? action.kind === 'reminder'
                    ? 'ops-alert-reminded'
                    : 'ops-alert-delivered'
                  : 'ops-alert-failed',
              key,
              action.transition,
              sendResult?.status ?? null,
              destination,
            )
          } catch {
            consola.error(`[${OPS_ALERT_WORKER}] audit write failed for condition=${key}`)
          }
          try {
            const upserted = await upsertConditionInbox(
              db,
              key as OpsAlertConditionKey,
              state.severity,
              obs?.count,
              now,
              action.kind,
              { reason: obs?.reason, correlationId: obs?.correlationId },
            )
            if (upserted === 'created') result.inboxCreated += 1
            else if (upserted === 'updated') result.inboxUpdated += 1
          } catch {
            consola.error(`[${OPS_ALERT_WORKER}] inbox upsert failed for condition=${key}`)
          }
          break
        }
        case 'send-recovery': {
          if (!pushChannel || !channelWasDelivered(prior!)) {
            result.suppressed += 1
            try {
              await auditOpsAlert(db, 'ops-alert-suppressed', key, action.transition, null, destination)
            } catch {
              consola.error(`[${OPS_ALERT_WORKER}] audit write failed for condition=${key}`)
            }
            result.inboxResolved += await resolveConditionInbox(db, key, now)
            await deleteState(db, key)
            result.statesDeleted += 1
            break
          }
          if (notifyBudgetSpent()) {
            result.notifyDeferred += 1
            break
          }
          notifyAttempts += 1
          const payload = buildNtfyPayload({
            severity: 'info',
            condition: key as OpsAlertConditionKey,
            env: envTag,
            ts: now,
          })
          const sendResult = await notify(payload, 'recovered')
          if (sendResult.delivered) {
            result.recoveries += 1
            try {
              await auditOpsAlert(db, 'ops-alert-recovered', key, action.transition, sendResult.status, destination)
            } catch {
              consola.error(`[${OPS_ALERT_WORKER}] audit write failed for condition=${key}`)
            }
            result.inboxResolved += await resolveConditionInbox(db, key, now)
            await deleteState(db, key)
            result.statesDeleted += 1
          } else {
            result.sendFailures += 1
            try {
              await auditOpsAlert(db, 'ops-alert-failed', key, action.transition, sendResult.status, destination)
            } catch {
              consola.error(`[${OPS_ALERT_WORKER}] audit write failed for condition=${key}`)
            }
          }
          break
        }
      }
    } catch {
      result.keyErrors += 1
      consola.error(`[${OPS_ALERT_WORKER}] state-machine step failed for condition=${key}`)
    }
  }

  if (result.notifyDeferred > 0) {
    consola.warn(
      `[${OPS_ALERT_WORKER}] notify budget spent (${MAX_NOTIFY_PER_TICK}/tick) — deferred=${result.notifyDeferred} sends retry next tick`,
    )
  }

  try {
    const hidden = allWorkers.filter((w) => !workerVisible(w, switches)).map((w) => workerConditionKey(w.name))
    const known = (key: string) => isOpsAlertConditionKey(key, validWorkerNames)
    await logAnnouncedState(db, envTag, observations, known, hidden)
  } catch {
    consola.error(`[${OPS_ALERT_WORKER}] state line could not be written`)
  }

  result.durationMs = Date.now() - startedMono
  return result
}

async function logAnnouncedState(
  db: Db,
  env: string,
  observations: ReadonlyMap<OpsAlertConditionKey, ConditionObservation>,
  isValidKey: (key: string) => boolean,
  hidden: ReadonlyArray<string>,
): Promise<void> {
  const states = await loadStates(db, isValidKey)
  for (const key of hidden) states.delete(key)
  const active = [...states]
    .filter(([, state]) => state.delivered || state.activeRuns >= 2)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, state]) => {
      const obs = observations.get(key as OpsAlertConditionKey)
      return {
        condition: key,
        severity: state.severity,
        ...(obs ? { reason: obs.reason } : {}),
        ...(obs?.count !== undefined ? { count: obs.count } : {}),
      }
    })
  consola.info(`[ops-alert] state=${JSON.stringify({ env, active })}`)
}

interface FailingWorker {
  name: string
  streak: number
  partly: boolean
}

async function evaluateFleet(
  db: Db,
  workers: ReadonlyArray<{ name: string; recommendedCron: string }>,
  nowMs: number,
): Promise<FailingWorker[]> {
  const lookbackStartIso = new Date(nowMs - FLEET_LOOKBACK_MS).toISOString()
  // why(perf): bounded by the 8-day lookback over the started_at index
  const runRows = await db.execute<{ worker_name: string; status: string; started_at_ms: string }>(sql`
    SELECT worker_name, status, started_at_ms
      FROM (
        SELECT worker_name,
               CASE WHEN status = 'success' AND ${partlyFailedSql(sql`result`)} THEN ${PARTLY_FAILED} ELSE status END AS status,
               (EXTRACT(EPOCH FROM started_at) * 1000)::bigint::text AS started_at_ms,
               ROW_NUMBER() OVER (PARTITION BY worker_name ORDER BY started_at DESC, id DESC) AS rn
          FROM worker_run
         WHERE started_at > ${lookbackStartIso}::timestamptz
      ) ranked
     WHERE rn <= ${FLEET_RUNS_PER_WORKER}
     ORDER BY worker_name, rn
  `)
  const successRows = await db.execute<{ worker_name: string; last_ms: string }>(sql`
    SELECT worker_name,
           (EXTRACT(EPOCH FROM MAX(started_at)) * 1000)::bigint::text AS last_ms
      FROM worker_run
     WHERE started_at > ${lookbackStartIso}::timestamptz
       AND status = 'success' AND NOT ${partlyFailedSql(sql`result`)}
     GROUP BY worker_name
  `)

  const runsByWorker = new Map<string, FleetRun[]>()
  for (const r of runRows) {
    const list = runsByWorker.get(r.worker_name) ?? []
    list.push({ status: r.status, startedAtMs: Number(r.started_at_ms) })
    runsByWorker.set(r.worker_name, list)
  }
  const lastSuccessByWorker = new Map<string, number>()
  for (const r of successRows) lastSuccessByWorker.set(r.worker_name, Number(r.last_ms))

  const failing: FailingWorker[] = []
  for (const w of workers) {
    const deadlineMs = workerDeadlineMs(w.recommendedCron)
    if (deadlineMs === null) {
      consola.warn(`[${OPS_ALERT_WORKER}] cannot parse recommendedCron for worker=${w.name} — fleet predicate skipped for it`)
      continue
    }
    const runs = runsByWorker.get(w.name) ?? []
    const verdict = isWorkerFailing({
      runs,
      lastSuccessMs: lastSuccessByWorker.get(w.name) ?? null,
      deadlineMs,
      nowMs,
    })
    if (verdict.failing) failing.push({ name: w.name, streak: verdict.streak, partly: latestRunPartlyFailed(runs, nowMs) })
  }
  return failing
}

async function evaluateDurations(
  db: Db,
  workers: ReadonlyArray<{ name: string }>,
  nowMs: number,
): Promise<string[]> {
  const lookbackStartIso = new Date(nowMs - FLEET_LOOKBACK_MS).toISOString()
  const rows = await db.execute<{ worker_name: string; duration_ms: number | string }>(sql`
    SELECT worker_name, duration_ms
      FROM (
        SELECT worker_name, duration_ms,
               ROW_NUMBER() OVER (PARTITION BY worker_name ORDER BY started_at DESC, id DESC) AS rn
          FROM worker_run
         WHERE started_at > ${lookbackStartIso}::timestamptz
           AND status <> 'running'
           AND duration_ms IS NOT NULL
           AND duration_ms >= 0
      ) ranked
     WHERE rn <= ${DURATION_RUNS_PER_WORKER}
     ORDER BY worker_name, rn
  `)
  const byWorker = new Map<string, number[]>()
  for (const r of rows) {
    const list = byWorker.get(r.worker_name) ?? []
    list.push(Number(r.duration_ms))
    byWorker.set(r.worker_name, list)
  }
  return workers.filter((w) => isWorkerNearDispatchBudget(byWorker.get(w.name) ?? [])).map((w) => w.name)
}

