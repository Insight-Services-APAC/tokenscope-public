// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { consola } from 'consola'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { runOpsAlert, type ConditionState, type OpsAlertOpts } from '../../../server/workers/ops-alert'
import type { OpsNotifyFn, OpsNotifyKind, OpsNotifyResult } from '../../../server/observability/ops-notify'
import {
  OPS_ALERT_PAYLOAD_ALLOWLIST,
  isOpsAlertReason,
  type OpsAlertPayload,
} from '../../../shared/ops-alert/conditions'
import type { IngestionLast24h, ReaderHealth } from '../../../server/azure/reader'
import type { NetCheckReport, NetCheckRecord } from '../../../server/azure/network-check'
import * as schema from '../../../drizzle/schema'
import { alertKind, countsForViewer } from '../../../server/alerts'
import { withRlsContext } from '../../../server/db/rls'

let t: TestDb
let regionId: string
let buId: string
let adminId: string

const NOW = new Date('2026-07-15T12:00:00Z')
const MIN = 60_000
const HOUR = 60 * MIN
const URL = 'https://example.invalid/ops-topic'

beforeAll(async () => {
  delete process.env.NUXT_OPS_ALERT_NTFY_URL
  delete process.env.OPS_ALERT_STALL_MINUTES
  delete process.env.OPS_ALERT_FLEET_THRESHOLD
  delete process.env.OPS_ALERT_REMIND_HOURS
  delete process.env.OPS_ALERT_INBOX_AGE_HOURS

  t = await startTestDb()
  const [region] = await t.db.insert(schema.region).values({ code: 'ops', displayName: 'OPS' }).returning()
  regionId = region!.id
  const [bu] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'ops.svc', code: 'ops-svc', displayName: 'OPS Services', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  buId = bu!.id
  const [admin] = await t.db
    .insert(schema.teammate)
    .values({
      entraOid: `oid-ops-admin-${randomUUID().slice(0, 8)}`,
      email: `ops.admin.${randomUUID().slice(0, 8)}@example.com`,
      regionId,
      orgUnitId: buId,
      role: 'platform-admin',
      isActive: true,
    })
    .returning({ id: schema.teammate.id })
  adminId = admin!.id
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM kv_store WHERE mount = 'ops-alert'`
  await t.client`DELETE FROM inbox_item`
  await t.client`DELETE FROM alert_condition WHERE kind = 'ops-alert'`
  await t.client`DELETE FROM worker_run`
  await t.client`DELETE FROM attribution_record`
  await t.client`DELETE FROM instance_attestation`
})

function mkNotify() {
  const calls: Array<{ payload: OpsAlertPayload; kind: OpsNotifyKind }> = []
  let scripted: OpsNotifyResult | null = null
  const fn: OpsNotifyFn = async (payload, kind) => {
    for (const key of Object.keys(payload)) {
      expect(OPS_ALERT_PAYLOAD_ALLOWLIST, `non-allowlisted payload key '${key}'`).toContain(key)
    }
    calls.push({ payload, kind })
    return scripted ?? { delivered: true, status: 200, disabled: false }
  }
  return {
    calls,
    fn,
    fail(status: number | null) {
      scripted = { delivered: false, status, disabled: false }
    },
    ok() {
      scripted = null
    },
  }
}

const okReader = async (): Promise<ReaderHealth> => ({ ok: true, kind: 'log-analytics', latencyMs: 1 })
const failReader = async (): Promise<ReaderHealth> => ({ ok: false, kind: 'log-analytics', latencyMs: 1, error: 'query status=Failure' })
const CLASSIFIED_CORRELATION_ID = '4f2c1b90-8a3d-4e51-9c77-b0e2a1d3f645'
const classifiedFailReader = async (): Promise<ReaderHealth> => ({
  ok: false,
  kind: 'log-analytics',
  latencyMs: 1,
  error: 'driver-unreachable',
  correlationId: CLASSIFIED_CORRELATION_ID,
})

function mkNetRecord(over: Partial<NetCheckRecord>): NetCheckRecord {
  return {
    service: 'svc',
    category: 'azure-monitor',
    host: 'example.host',
    port: 443,
    expectedZone: 'zone',
    expectPrivate: true,
    addresses: [],
    resolvesPrivate: false,
    reachable: null,
    tcpLatencyMs: null,
    verdict: 'ok',
    ...over,
  }
}

function netReport(records: NetCheckRecord[]): NetCheckReport {
  return {
    generatedNote: 'test',
    vnetHint: 'test-vnet',
    records,
    summary: { total: records.length, ok: 0, dnsOnly: 0, zoneNotLinked: 0, unreachable: 0, dnsFail: 0, notWired: 0 },
    itReport: '',
  }
}

const okNetwork = async () => netReport([])

const ingestionMb = (megabytes: number | null) => async (): Promise<IngestionLast24h> => ({
  megabytes,
  kind: 'log-analytics',
  latencyMs: 1,
  ...(megabytes === null ? { error: 'query status=PartialFailure' } : {}),
})
const quietIngestion = ingestionMb(10)
const CAP_GB = 2

interface RunOver {
  at?: Date
  telemetry?: () => Promise<ReaderHealth>
  network?: () => Promise<NetCheckReport>
  ingestion?: () => Promise<IngestionLast24h>
  capGb?: number | null
  workers?: OpsAlertOpts['workers']
  thresholds?: OpsAlertOpts['thresholds']
  stallLoaders?: OpsAlertOpts['stallLoaders']
  durationEvaluator?: OpsAlertOpts['durationEvaluator']
  probeTimeoutMs?: number
  telemetryProbeTimeoutMs?: number
  totalDeadlineMs?: number
  notify: OpsNotifyFn
}

async function run(over: RunOver) {
  return runOpsAlert(t.db, {
    now: over.at ?? NOW,
    ntfyUrl: URL,
    envTag: 'dev',
    notify: over.notify,
    probes: {
      telemetryRead: over.telemetry ?? okReader,
      network: over.network ?? okNetwork,
      telemetryIngestion: over.ingestion ?? quietIngestion,
    },
    telemetryDailyCapGb: over.capGb !== undefined ? over.capGb : CAP_GB,
    workers: over.workers ?? [],
    thresholds: over.thresholds,
    ...(over.stallLoaders !== undefined ? { stallLoaders: over.stallLoaders } : {}),
    ...(over.durationEvaluator !== undefined ? { durationEvaluator: over.durationEvaluator } : {}),
    ...(over.probeTimeoutMs !== undefined ? { probeTimeoutMs: over.probeTimeoutMs } : {}),
    ...(over.telemetryProbeTimeoutMs !== undefined
      ? { telemetryProbeTimeoutMs: over.telemetryProbeTimeoutMs }
      : {}),
    ...(over.totalDeadlineMs !== undefined ? { totalDeadlineMs: over.totalDeadlineMs } : {}),
  })
}

const PAGE_TICK_MS = 15 * MIN
function pagedAt(over: RunOver): Date {
  return new Date((over.at ?? NOW).getTime() + PAGE_TICK_MS)
}
async function armAndPage(over: RunOver) {
  await run({ ...over, at: over.at ?? NOW })
  return run({ ...over, at: pagedAt(over) })
}

async function insertRun(worker: string, status: string, startedAtMs: number, rowsAffected: number | null = null): Promise<void> {
  const started = new Date(startedAtMs).toISOString()
  const finished = status === 'running' ? null : started
  await t.client`
    INSERT INTO worker_run (worker_name, status, started_at, finished_at, rows_affected, result)
    VALUES (${worker}, ${status}, ${started}::timestamptz, ${finished}::timestamptz, ${rowsAffected},
            ${status === 'running' ? null : '{"sessionsProcessed":5,"errors":0}'}::jsonb)
  `
}

async function insertResultRun(worker: string, startedAtMs: number, result: unknown): Promise<void> {
  const at = new Date(startedAtMs).toISOString()
  await t.client`
    INSERT INTO worker_run (worker_name, status, started_at, finished_at, result)
    VALUES (${worker}, 'success', ${at}::timestamptz, ${at}::timestamptz, ${JSON.stringify(result)}::text::jsonb)`
}

async function insertTimedRun(worker: string, status: string, startedAtMs: number, durationMs: number | null): Promise<void> {
  const started = new Date(startedAtMs).toISOString()
  await t.client`
    INSERT INTO worker_run (worker_name, status, started_at, finished_at, duration_ms)
    VALUES (${worker}, ${status}, ${started}::timestamptz,
            ${status === 'running' ? null : started}::timestamptz, ${durationMs})
  `
}

async function seedFleetEmit(bearerAtMs: number): Promise<void> {
  const instanceId = randomUUID()
  await t.db.insert(schema.instanceAttestation).values({
    instanceId,
    principalOid: `oid-${instanceId}`,
    teammateId: adminId,
    projectCodeHash: `h-${instanceId.slice(0, 8)}`,
    rawProjectCode: 'OPS',
    tool: 'claude-code',
    sessionTokenHash: `tok-${instanceId}`,
    tsStart: new Date(bearerAtMs - MIN),
    lastBearerAt: new Date(bearerAtMs),
    regionId,
    orgUnitId: buId,
    costOwningUnitId: buId,
  })
}

async function kvState(key: string): Promise<ConditionState | null> {
  const rows = await t.client<{ value: string }[]>`
    SELECT value FROM kv_store WHERE mount = 'ops-alert' AND key = ${key}`
  return rows[0] ? (JSON.parse(rows[0].value) as ConditionState) : null
}

async function kvCount(): Promise<number> {
  const rows = await t.client<{ c: string }[]>`
    SELECT COUNT(*)::text AS c FROM kv_store WHERE mount = 'ops-alert'`
  return Number(rows[0]!.c)
}

async function openOpsItems(key: string): Promise<Array<{ severity: string; body: Record<string, unknown> }>> {
  const rows = await t.client<{ severity: string; body: Record<string, unknown> }[]>`
    SELECT facts->>'severity' AS severity, facts AS body FROM alert_condition
     WHERE kind = 'ops-alert' AND subject_key = ${`ops:${key}`} AND cleared_at IS NULL`
  return [...rows]
}

async function diagnosticsCount(): Promise<number | undefined> {
  const counts = await withRlsContext(
    t.db,
    { userTeammateId: adminId, userRole: 'global-finops', userRegionId: '', userOrgPath: '' },
    (tx) => countsForViewer(tx),
  )
  return counts['admin-diagnostics']
}

async function auditCount(eventType: string, condition: string): Promise<number> {
  const rows = await t.client<{ c: string }[]>`
    SELECT COUNT(*)::text AS c FROM audit_event
     WHERE event_type = ${eventType} AND payload->>'condition' = ${condition}`
  return Number(rows[0]!.c)
}

describe('no push channel configured (A1)', () => {
  const tick = (at: Date, notify: OpsNotifyFn, telemetry = failReader, ntfyUrl = '') =>
    runOpsAlert(t.db, {
      now: at,
      ntfyUrl,
      envTag: 'dev',
      notify,
      probes: { telemetryRead: telemetry, network: okNetwork, telemetryIngestion: quietIngestion },
      telemetryDailyCapGb: CAP_GB,
      workers: [],
    })
  const at = (n: number) => new Date(NOW.getTime() + n * 15 * MIN)
  const stateLines = (spy: ReturnType<typeof vi.spyOn>) =>
    spy.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith('[ops-alert] state='))
      .map((l) => JSON.parse(l.slice('[ops-alert] state='.length)) as { env: string; active: unknown[] })

  it('evaluates, writes the inbox and the audit log, pushes nothing, and logs what is active', async () => {
    const notify = mkNotify()
    const info = vi.spyOn(consola, 'info')
    const suppressed = await auditCount('ops-alert-suppressed', 'telemetry-read')

    const res1 = await tick(at(0), notify.fn)
    expect(res1.pushChannel).toBe(false)
    const res2 = await tick(at(1), notify.fn)
    expect(res2.suppressed).toBe(1)
    expect((await openOpsItems('telemetry-read')).length).toBe(1)
    expect(await auditCount('ops-alert-suppressed', 'telemetry-read')).toBe(suppressed + 1)

    await tick(at(2), notify.fn, okReader)
    await tick(at(3), notify.fn, okReader)
    expect(await kvCount()).toBe(0)
    expect((await openOpsItems('telemetry-read')).length).toBe(0)
    expect(notify.calls.length).toBe(0)

    const announced = [{ condition: 'telemetry-read', severity: 'critical', reason: 'probe-unhealthy' }]
    expect(stateLines(info)).toEqual([
      { env: 'dev', active: [] },
      { env: 'dev', active: announced },
      { env: 'dev', active: [{ condition: 'telemetry-read', severity: 'critical' }] },
      { env: 'dev', active: [] },
    ])
    info.mockRestore()
  })

  it('lists a condition on the state line even while its push keeps failing', async () => {
    const notify = mkNotify()
    notify.fail(503)
    const info = vi.spyOn(consola, 'info')
    await tick(at(0), notify.fn, failReader, URL)
    const res = await tick(at(1), notify.fn, failReader, URL)
    expect(res.sendFailures).toBe(1)
    expect(stateLines(info).at(-1)!.active).toEqual([
      { condition: 'telemetry-read', severity: 'critical', reason: 'probe-unhealthy' },
    ])
    info.mockRestore()
  })

  it('a condition that was pushed still recovers after the channel is removed', async () => {
    const notify = mkNotify()
    await tick(at(0), notify.fn, failReader, URL)
    await tick(at(1), notify.fn, failReader, URL)
    expect(notify.calls.length).toBe(1)

    await tick(at(2), notify.fn, okReader)
    const res = await tick(at(3), notify.fn, okReader)
    expect(res.sendFailures).toBe(0)
    expect(notify.calls.length).toBe(1)
    expect(await kvCount()).toBe(0)
  })
})

describe('CRITICAL is two-run damped too (D3) — telemetry-read', () => {
  it('withholds on the first failing run, pages on the second, with inbox + audit parity, then holds', async () => {
    const notify = mkNotify()
    const before = await auditCount('ops-alert-delivered', 'telemetry-read')

    const res1 = await run({ notify: notify.fn, telemetry: failReader })
    expect(res1.conditions['telemetry-read']).toEqual({ severity: 'critical', reason: 'probe-unhealthy' })
    expect(notify.calls.length).toBe(0)
    expect(res1.sent).toBe(0)
    expect(await kvState('telemetry-read')).toMatchObject({ delivered: false, activeRuns: 1 })

    const at2 = new Date(NOW.getTime() + 15 * MIN)
    const res2 = await run({ notify: notify.fn, telemetry: failReader, at: at2 })
    expect(notify.calls.length).toBe(1)
    expect(notify.calls[0]!.kind).toBe('alert')
    expect(notify.calls[0]!.payload).toMatchObject({ severity: 'critical', condition: 'telemetry-read', env: 'dev' })
    expect(res2.sent).toBe(1)

    const state = await kvState('telemetry-read')
    expect(state).toMatchObject({ delivered: true, lastSentAtMs: at2.getTime(), severity: 'critical' })

    const items = await openOpsItems('telemetry-read')
    expect(items.length).toBe(1)
    expect(items[0]!.severity).toBe('critical')
    expect(alertKind('ops-alert').severity).toBe('urgent')
    expect(items[0]!.body.condition).toBe('telemetry-read')
    expect(items[0]!.body.reason).toBe('probe-unhealthy')
    expect(items[0]!.body.line).toBe('TokenScope ops alert: telemetry-read is critical')
    expect(await diagnosticsCount()).toBe(1)
    const [inbox] = await t.client<{ n: string }[]>`SELECT COUNT(*)::text AS n FROM inbox_item WHERE category = 'ops-alert'`
    expect(Number(inbox!.n)).toBe(0)
    expect(await auditCount('ops-alert-delivered', 'telemetry-read')).toBe(before + 1)

    const res3 = await run({ notify: notify.fn, telemetry: failReader, at: new Date(NOW.getTime() + 30 * MIN) })
    expect(res3.sent).toBe(0)
    expect(notify.calls.length).toBe(1)
    expect((await openOpsItems('telemetry-read')).length).toBe(1)
  })
})

describe('send-then-persist (ar-M16)', () => {
  it('a failed POST leaves NO last-sent marker — the next run retries; inbox/audit are independent', async () => {
    const notify = mkNotify()
    notify.fail(500)
    const failedBefore = await auditCount('ops-alert-failed', 'telemetry-read')

    await run({ notify: notify.fn, telemetry: failReader })
    expect(notify.calls.length).toBe(0)

    const at2 = new Date(NOW.getTime() + 15 * MIN)
    const res = await run({ notify: notify.fn, telemetry: failReader, at: at2 })
    expect(res.sendFailures).toBe(1)
    expect(notify.calls.length).toBe(1)

    const state = await kvState('telemetry-read')
    expect(state).toMatchObject({ delivered: false, lastSentAtMs: null })
    expect(await auditCount('ops-alert-failed', 'telemetry-read')).toBe(failedBefore + 1)
    expect((await openOpsItems('telemetry-read')).length).toBe(1)

    notify.ok()
    const at3 = new Date(NOW.getTime() + 30 * MIN)
    const res2 = await run({ notify: notify.fn, telemetry: failReader, at: at3 })
    expect(res2.sent).toBe(1)
    expect(notify.calls.length).toBe(2)
    expect(await kvState('telemetry-read')).toMatchObject({ delivered: true, lastSentAtMs: at3.getTime() })
    expect((await openOpsItems('telemetry-read')).length).toBe(1)
  })
})

describe('recovery is DELIVERED-only (ar-M15)', () => {
  it('a never-announced flap clears silently — no recovery notice, key dropped', async () => {
    const notify = mkNotify()
    const flapper = { name: 'ft-flap', recommendedCron: '*/15 * * * *' }
    await insertRun('ft-flap', 'failure', NOW.getTime() - 10 * MIN)
    await insertRun('ft-flap', 'failure', NOW.getTime() - 25 * MIN)
    await run({ notify: notify.fn, workers: [flapper] })
    expect(await kvCount()).toBe(1)

    await t.client`DELETE FROM worker_run WHERE worker_name = 'ft-flap'`
    const res = await run({ notify: notify.fn, workers: [flapper], at: new Date(NOW.getTime() + 15 * MIN) })
    expect(res.statesDeleted).toBe(1)
    expect(res.recoveries).toBe(0)
    expect(notify.calls.length).toBe(0)
    expect(await kvCount()).toBe(0)
  })

  it('a delivered condition recovers only after ONE FULL clear run, resolving its inbox item', async () => {
    const notify = mkNotify()
    await armAndPage({ notify: notify.fn, telemetry: failReader })
    expect(notify.calls.length).toBe(1)
    const recoveredBefore = await auditCount('ops-alert-recovered', 'telemetry-read')

    const clear1 = await run({ notify: notify.fn, at: new Date(NOW.getTime() + 30 * MIN) })
    expect(clear1.recoveries).toBe(0)
    expect(notify.calls.length).toBe(1)
    expect(await kvState('telemetry-read')).toMatchObject({ clearRuns: 1 })

    const clear2 = await run({ notify: notify.fn, at: new Date(NOW.getTime() + 45 * MIN) })
    expect(clear2.recoveries).toBe(1)
    expect(notify.calls.length).toBe(2)
    expect(notify.calls[1]!.kind).toBe('recovered')
    expect(notify.calls[1]!.payload).toMatchObject({ severity: 'info', condition: 'telemetry-read' })
    expect(await kvState('telemetry-read')).toBeNull()
    expect((await openOpsItems('telemetry-read')).length).toBe(0)
    expect(clear2.inboxResolved).toBe(1)
    expect(await diagnosticsCount()).toBeUndefined()
    expect(await auditCount('ops-alert-recovered', 'telemetry-read')).toBe(recoveredBefore + 1)
  })

  it('a failed RECOVERED post keeps the key retryable (same ar-M16 shape as alerts)', async () => {
    const notify = mkNotify()
    await armAndPage({ notify: notify.fn, telemetry: failReader })
    await run({ notify: notify.fn, at: new Date(NOW.getTime() + 30 * MIN) })

    notify.fail(null)
    const failedAttempt = await run({ notify: notify.fn, at: new Date(NOW.getTime() + 45 * MIN) })
    expect(failedAttempt.recoveries).toBe(0)
    expect(failedAttempt.sendFailures).toBe(1)
    expect(await kvState('telemetry-read')).not.toBeNull()

    notify.ok()
    const retried = await run({ notify: notify.fn, at: new Date(NOW.getTime() + 60 * MIN) })
    expect(retried.recoveries).toBe(1)
    expect(await kvState('telemetry-read')).toBeNull()
  })
})

describe('recovery is pushed only when the raise was (warnings recover in the inbox)', () => {
  const rec = { name: 'ft-rec', recommendedCron: '*/15 * * * *' }
  const at = (min: number) => new Date(NOW.getTime() + min * MIN)

  it('a per-worker WARNING recovers with no push: inbox resolved, key dropped, audited as suppressed', async () => {
    const notify = mkNotify()
    await insertRun('ft-rec', 'failure', NOW.getTime() - 10 * MIN)
    await insertRun('ft-rec', 'failure', NOW.getTime() - 25 * MIN)
    await armAndPage({ notify: notify.fn, workers: [rec] })
    expect(await kvState('worker:ft-rec')).toMatchObject({ delivered: true, channelDelivered: false })
    expect((await openOpsItems('worker:ft-rec')).length).toBe(1)

    await t.client`DELETE FROM worker_run WHERE worker_name = 'ft-rec'`
    await run({ notify: notify.fn, workers: [rec], at: at(30) })
    const recovered = await run({ notify: notify.fn, workers: [rec], at: at(45) })
    expect(notify.calls.length, 'neither the raise nor the recovery reached the phone').toBe(0)
    expect(recovered.recoveries).toBe(0)
    expect(recovered.suppressed).toBe(1)
    expect(await kvState('worker:ft-rec')).toBeNull()
    expect((await openOpsItems('worker:ft-rec')).length).toBe(0)
    expect(await auditCount('ops-alert-recovered', 'worker:ft-rec')).toBe(0)
  })

  it('state persisted before the field existed: a warning is read as never pushed, a critical as pushed', async () => {
    const notify = mkNotify()
    const legacy = (severity: 'warning' | 'critical') =>
      JSON.stringify({ severity, activeRuns: 2, delivered: true, lastSentAtMs: NOW.getTime(), clearRuns: 1 })
    await t.client`INSERT INTO kv_store (mount, key, value) VALUES
      ('ops-alert', 'worker:ft-rec', ${legacy('warning')}),
      ('ops-alert', 'telemetry-read', ${legacy('critical')})`

    const res = await run({ notify: notify.fn, workers: [rec], at: at(15) })
    expect(notify.calls.map((c) => c.payload.condition)).toEqual(['telemetry-read'])
    expect(res.recoveries).toBe(1)
    expect(res.suppressed).toBe(1)
    expect(await kvCount()).toBe(0)
  })

  it('one systemic failure: the pushed CRITICAL recovers on the phone, its per-worker warnings in the inbox only', async () => {
    const notify = mkNotify()
    const fleet = ['ft-a', 'ft-b', 'ft-c', 'ft-d'].map((name) => ({ name, recommendedCron: '*/15 * * * *' }))
    for (const w of fleet) {
      await insertRun(w.name, 'failure', NOW.getTime() - 10 * MIN)
      await insertRun(w.name, 'failure', NOW.getTime() - 25 * MIN)
    }
    await armAndPage({ notify: notify.fn, workers: fleet, thresholds: { fleetThreshold: 4 } })
    expect(notify.calls.length).toBe(1)
    await t.client`DELETE FROM worker_run`
    await run({ notify: notify.fn, workers: fleet, at: at(30) })
    const res = await run({ notify: notify.fn, workers: fleet, at: at(45) })
    expect(res.recoveries).toBe(1)
    expect(notify.calls.map((c) => [c.kind, c.payload.condition])).toEqual([
      ['alert', 'worker-fleet'],
      ['recovered', 'worker-fleet'],
    ])
  })
})

describe('reminder cadence (A3)', () => {
  it('reminds every remindHours while unresolved, updating the inbox item in place', async () => {
    const notify = mkNotify()
    const deliveredAt = new Date(NOW.getTime() + 15 * MIN)
    await armAndPage({ notify: notify.fn, telemetry: failReader })
    const remindedBefore = await auditCount('ops-alert-reminded', 'telemetry-read')

    const early = await run({ notify: notify.fn, telemetry: failReader, at: new Date(deliveredAt.getTime() + 3 * HOUR) })
    expect(early.reminders).toBe(0)
    expect(notify.calls.length).toBe(1)

    const dueAt = new Date(deliveredAt.getTime() + 7 * HOUR)
    const due = await run({ notify: notify.fn, telemetry: failReader, at: dueAt })
    expect(due.reminders).toBe(1)
    expect(notify.calls.length).toBe(2)
    expect(notify.calls[1]!.kind).toBe('reminder')
    expect(await kvState('telemetry-read')).toMatchObject({ lastSentAtMs: dueAt.getTime() })
    expect(await auditCount('ops-alert-reminded', 'telemetry-read')).toBe(remindedBefore + 1)

    expect(due.inboxUpdated).toBe(1)
    expect(due.inboxCreated).toBe(0)
    const items = await openOpsItems('telemetry-read')
    expect(items.length).toBe(1)
    expect(items[0]!.body.last_reminded_at).toBe(dueAt.toISOString())

    const soonAfter = await run({ notify: notify.fn, telemetry: failReader, at: new Date(dueAt.getTime() + 15 * MIN) })
    expect(soonAfter.reminders).toBe(0)
    expect(notify.calls.length).toBe(2)
  })
})

describe('the fleet predicate (A2.3)', () => {
  const alpha = { name: 'ft-alpha', recommendedCron: '*/15 * * * *' }

  it('SKIPPED resets the failure streak — disable/re-enable must not resurrect old failures (ar-M12)', async () => {
    const notify = mkNotify()
    await insertRun('ft-alpha', 'failure', NOW.getTime() - 10 * MIN)
    await insertRun('ft-alpha', 'skipped', NOW.getTime() - 25 * MIN)
    await insertRun('ft-alpha', 'failure', NOW.getTime() - 40 * MIN)
    await insertRun('ft-alpha', 'failure', NOW.getTime() - 55 * MIN)

    const res = await run({ notify: notify.fn, workers: [alpha] })
    expect(res.conditions['worker:ft-alpha']).toBeUndefined()
    expect(notify.calls.length).toBe(0)
    expect(await kvCount()).toBe(0)
  })

  it('two consecutive failures + missed deadline = warning, two-run damped', async () => {
    const notify = mkNotify()
    await insertRun('ft-alpha', 'failure', NOW.getTime() - 10 * MIN)
    await insertRun('ft-alpha', 'failure', NOW.getTime() - 25 * MIN)

    const res1 = await run({ notify: notify.fn, workers: [alpha] })
    expect(res1.conditions['worker:ft-alpha']).toEqual({ severity: 'warning', reason: 'worker-failing', count: 2 })
    expect(notify.calls.length).toBe(0)

    const res2 = await run({ notify: notify.fn, workers: [alpha], at: new Date(NOW.getTime() + 15 * MIN) })
    expect(res2.sent).toBe(0)
    expect(res2.suppressed).toBe(1)
    expect(notify.calls.length, 'a warning must never reach the channel').toBe(0)
    expect(await kvState('worker:ft-alpha')).toMatchObject({ delivered: true })
    expect(await auditCount('ops-alert-suppressed', 'worker:ft-alpha')).toBe(1)
    expect(await auditCount('ops-alert-delivered', 'worker:ft-alpha')).toBe(0)
  })

  it('runs that finish with an errored enterprise or scope raise the warning as failing in part, and a clean run clears it', async () => {
    for (const errored of [{ enterprisesErrored: 1, failureReasons: '2026-11 save code 22P02' }, { scopesErrored: 2 }, { partsFailed: 1 }]) {
      await t.client`DELETE FROM worker_run WHERE worker_name = 'ft-alpha'`
      await insertResultRun('ft-alpha', NOW.getTime() - 10 * MIN, errored)
      await insertResultRun('ft-alpha', NOW.getTime() - 25 * MIN, errored)
      const res = await run({ notify: mkNotify().fn, workers: [alpha] })
      expect(res.conditions['worker:ft-alpha']).toEqual({ severity: 'warning', reason: 'worker-partly-failing', count: 2 })
    }
    await insertResultRun('ft-alpha', NOW.getTime() - MIN, { enterprisesErrored: 0, monthsProcessed: 2 })
    expect((await run({ notify: mkNotify().fn, workers: [alpha] })).conditions['worker:ft-alpha']).toBeUndefined()
  })

  it('a worker that goes from failing in part to failing says so in the open item at once, and pages nobody', async () => {
    const notify = mkNotify()
    await insertResultRun('ft-alpha', NOW.getTime() - 10 * MIN, { scopesErrored: 1 })
    await insertResultRun('ft-alpha', NOW.getTime() - 25 * MIN, { scopesErrored: 1 })
    const tick = (minutes: number) => run({ notify: notify.fn, workers: [alpha], at: new Date(NOW.getTime() + minutes * MIN) })
    await tick(0)
    await tick(15)
    expect((await openOpsItems('worker:ft-alpha')).map((i) => i.body.reason)).toEqual(['worker-partly-failing'])
    expect((await tick(16)).inboxUpdated, 'the same cause writes nothing').toBe(0)
    await insertRun('ft-alpha', 'failure', NOW.getTime() + 17 * MIN)
    await insertRun('ft-alpha', 'failure', NOW.getTime() + 27 * MIN)
    expect((await tick(30)).inboxUpdated).toBe(1)
    expect((await openOpsItems('worker:ft-alpha')).map((i) => i.body.reason)).toEqual(['worker-failing'])
    expect(notify.calls).toEqual([])
  })

  it('runs that carry only other warnings, or a result the check cannot read, raise nothing', async () => {
    const quiet = [{ unsettledOrgMonths: 1, skippedUnresolved: 4, enterprisesSkippedNoCredential: 1 }, { enterprisesErrored: '3' }, null, [1], 'text']
    for (const result of quiet) {
      await t.client`DELETE FROM worker_run WHERE worker_name = 'ft-alpha'`
      await insertResultRun('ft-alpha', NOW.getTime() - 10 * MIN, result)
      await insertResultRun('ft-alpha', NOW.getTime() - 25 * MIN, result)
      expect((await run({ notify: mkNotify().fn, workers: [alpha] })).conditions['worker:ft-alpha'], JSON.stringify(result)).toBeUndefined()
    }
  })

  it('workers failing only in part never add up to the critical page', async () => {
    const fleet = ['ft-a', 'ft-b', 'ft-c', 'ft-d'].map((name) => ({ name, recommendedCron: '*/15 * * * *' }))
    for (const w of fleet) {
      await insertResultRun(w.name, NOW.getTime() - 10 * MIN, { scopesErrored: 1 })
      await insertResultRun(w.name, NOW.getTime() - 25 * MIN, { scopesErrored: 1 })
    }
    const res = await run({ notify: mkNotify().fn, workers: fleet, thresholds: { fleetThreshold: 4 } })
    expect(res.conditions['worker:ft-a']).toMatchObject({ severity: 'warning', reason: 'worker-partly-failing' })
    expect(res.conditions['worker-fleet']).toBeUndefined()
  })

  it('an overdue RUNNING row counts as a failure; a fresh one is no evidence (ar-M12)', async () => {
    const notify = mkNotify()
    await insertRun('ft-wedge', 'running', NOW.getTime() - 10 * MIN)
    await insertRun('ft-wedge', 'failure', NOW.getTime() - 30 * MIN)
    await insertRun('ft-fresh', 'running', NOW.getTime() - MIN)
    await insertRun('ft-fresh', 'failure', NOW.getTime() - 20 * MIN)

    const res = await run({
      notify: notify.fn,
      workers: [
        { name: 'ft-wedge', recommendedCron: '*/15 * * * *' },
        { name: 'ft-fresh', recommendedCron: '*/15 * * * *' },
      ],
    })
    expect(res.conditions['worker:ft-wedge']).toMatchObject({ severity: 'warning', reason: 'worker-failing' })
    expect(res.conditions['worker:ft-fresh']).toBeUndefined()
  })

  it('the cadence-aware deadline (3× interval) suppresses while a success is inside it (ar-M13)', async () => {
    const notify = mkNotify()
    const slow = { name: 'ft-slow', recommendedCron: '0 */6 * * *' }
    await insertRun('ft-slow', 'failure', NOW.getTime() - 10 * MIN)
    await insertRun('ft-slow', 'failure', NOW.getTime() - 25 * MIN)
    await insertRun('ft-slow', 'success', NOW.getTime() - 2 * HOUR)

    const withinDeadline = await run({ notify: notify.fn, workers: [slow] })
    expect(withinDeadline.conditions['worker:ft-slow']).toBeUndefined()

    await t.client`DELETE FROM worker_run WHERE worker_name = 'ft-slow' AND status = 'success'`
    await insertRun('ft-slow', 'success', NOW.getTime() - 20 * HOUR)
    const missedDeadline = await run({ notify: notify.fn, workers: [slow] })
    expect(missedDeadline.conditions['worker:ft-slow']).toMatchObject({ severity: 'warning', reason: 'worker-failing' })
  })

  it('≥ fleetThreshold independently-failing workers = worker-fleet CRITICAL, announced on the second run', async () => {
    const notify = mkNotify()
    const fleet = ['ft-a', 'ft-b', 'ft-c', 'ft-d'].map((name) => ({ name, recommendedCron: '*/15 * * * *' }))
    for (const w of fleet) {
      await insertRun(w.name, 'failure', NOW.getTime() - 10 * MIN)
      await insertRun(w.name, 'failure', NOW.getTime() - 25 * MIN)
    }
    const over = { notify: notify.fn, workers: fleet, thresholds: { fleetThreshold: 4 } }

    const res1 = await run(over)
    expect(res1.conditions['worker-fleet']).toEqual({ severity: 'critical', reason: 'workers-failing', count: 4 })
    expect(res1.conditions['worker:ft-a']).toEqual({ severity: 'warning', reason: 'worker-failing', count: 2 })
    expect(notify.calls.length).toBe(0)

    const res2 = await run({ ...over, at: pagedAt(over) })
    expect(res2.sent, 'exactly one push for one systemic failure').toBe(1)
    expect(res2.suppressed, 'the four per-worker warnings, announced not pushed').toBe(4)
    expect(notify.calls.length).toBe(1)
    expect(notify.calls[0]!.payload).toMatchObject({ severity: 'critical', condition: 'worker-fleet', count: 4 })
  })
})

describe('attribution stall (A2.2)', () => {
  async function seedZeroWriteStreak(coverage: 'rows-arrived' | 'no-rows' | 'unknown' = 'rows-arrived'): Promise<void> {
    const cov = JSON.stringify({ status: coverage, rowsReceived: coverage === 'rows-arrived' ? 42 : coverage === 'no-rows' ? 0 : null })
    for (const agoMin of [5, 35, 65, 95]) {
      await t.client`
        INSERT INTO worker_run (worker_name, status, started_at, finished_at, rows_affected, result)
        VALUES ('azure-monitor-read', 'success',
                ${new Date(NOW.getTime() - agoMin * MIN).toISOString()}::timestamptz,
                ${new Date(NOW.getTime() - agoMin * MIN).toISOString()}::timestamptz,
                0, ${`{"sessionsProcessed":5,"attributionRowsWritten":0,"errors":0,"newEventsSeen":5,"sourceCoverage":${cov}}`}::jsonb)
      `
    }
  }

  it('joiner writing nothing for the stall window WHILE the fleet emits = critical page', async () => {
    const notify = mkNotify()
    await seedFleetEmit(NOW.getTime() - 10 * MIN)
    await seedZeroWriteStreak()

    const res = await armAndPage({ notify: notify.fn })
    expect(res.conditions['attribution-stall']).toEqual({
      severity: 'critical',
      reason: 'source-backlog',
      count: 4,
    })
    expect(notify.calls.length).toBe(1)
    expect(notify.calls[0]!.payload).toMatchObject({ severity: 'critical', condition: 'attribution-stall' })
  })

  it('an IDLE estate is silent — same zero-writes, but nothing arrived at the DCR (coverage no-rows)', async () => {
    const notify = mkNotify()
    await seedFleetEmit(NOW.getTime() - 3 * HOUR)
    await seedZeroWriteStreak('no-rows')

    const res = await run({ notify: notify.fn })
    expect(res.conditions['attribution-stall']).toBeUndefined()
    expect(notify.calls.length).toBe(0)
  })
})

describe('probe budget (ar-H6)', () => {
  const hang = () => new Promise<never>(() => {})

  it('hung probes resolve the run inside the deadline and read as RED, reason probe-timeout', async () => {
    const notify = mkNotify()
    const started = Date.now()
    const res = await run({
      notify: notify.fn,
      telemetry: hang as () => Promise<ReaderHealth>,
      network: hang as () => Promise<NetCheckReport>,
      probeTimeoutMs: 150,
      telemetryProbeTimeoutMs: 150,
      totalDeadlineMs: 1_500,
    })
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(res.conditions['telemetry-read']).toEqual({ severity: 'critical', reason: 'probe-timeout' })
    expect(res.conditions['probe-network']).toEqual({ severity: 'critical', reason: 'probe-timeout' })
    expect(notify.calls.length).toBe(0)
  })

  it('the telemetry probe has its OWN budget — the shared per-probe one does not bound it (D4)', async () => {
    const notify = mkNotify()
    const slowButHealthy = async (): Promise<ReaderHealth> => {
      await new Promise((r) => setTimeout(r, 200))
      return { ok: true, kind: 'log-analytics', latencyMs: 200 }
    }
    const res = await run({
      notify: notify.fn,
      telemetry: slowButHealthy,
      probeTimeoutMs: 60,
      telemetryProbeTimeoutMs: 400,
      totalDeadlineMs: 5_000,
    })
    expect(res.conditions['telemetry-read']).toBeUndefined()
    expect(notify.calls.length).toBe(0)
  })
})

describe('a timed-out probe and an errored probe are DIFFERENT faults (D1)', () => {
  const hang = () => new Promise<never>(() => {})

  it('records probe-timeout vs the classified reason — the assertion whose absence cost four hours', async () => {
    const timedOut = await run({
      notify: mkNotify().fn,
      telemetry: hang as () => Promise<ReaderHealth>,
      probeTimeoutMs: 5_000,
      telemetryProbeTimeoutMs: 100,
      totalDeadlineMs: 2_000,
    })
    expect(timedOut.conditions['telemetry-read']).toEqual({ severity: 'critical', reason: 'probe-timeout' })

    await t.client`DELETE FROM kv_store WHERE mount = 'ops-alert'`
    const errored = await run({ notify: mkNotify().fn, telemetry: classifiedFailReader })
    expect(errored.conditions['telemetry-read']).toEqual({
      severity: 'critical',
      reason: 'driver-unreachable',
      correlationId: CLASSIFIED_CORRELATION_ID,
    })

    expect(errored.conditions['telemetry-read']!.reason).not.toBe(timedOut.conditions['telemetry-read']!.reason)
    expect(timedOut.conditions['telemetry-read']!.correlationId).toBeUndefined()
  })

  it('a probe that THROWS is neither a timeout nor a classified fault', async () => {
    const res = await run({
      notify: mkNotify().fn,
      telemetry: async () => {
        throw new Error('reader blew up')
      },
    })
    expect(res.conditions['telemetry-read']).toEqual({ severity: 'critical', reason: 'probe-threw' })
  })

  it('a non-vocabulary status string never travels as a reason — it degrades to probe-unhealthy', async () => {
    const res = await run({
      notify: mkNotify().fn,
      telemetry: async () => ({ ok: false, kind: 'local', latencyMs: 1, error: 'HTTP 404' }),
    })
    expect(res.conditions['telemetry-read']).toEqual({ severity: 'critical', reason: 'probe-unhealthy' })
    expect(JSON.stringify(res.conditions)).not.toContain('HTTP 404')
  })

  it('a later reason WITHOUT a correlation id clears the previous one — never pairs a new reason with a stale id (D2)', async () => {
    await armAndPage({ telemetry: classifiedFailReader })
    const first = await openOpsItems('telemetry-read')
    expect(first[0]!.body.reason).toBe('driver-unreachable')
    expect(first[0]!.body.correlation_id).toBe(CLASSIFIED_CORRELATION_ID)

    await armAndPage({
      telemetry: (() => new Promise<never>(() => {})) as () => Promise<ReaderHealth>,
      telemetryProbeTimeoutMs: 100,
      totalDeadlineMs: 2_000,
    })
    const second = await openOpsItems('telemetry-read')
    expect(second.length).toBe(1)
    expect(second[0]!.body.reason).toBe('probe-timeout')
    expect(second[0]!.body.correlation_id).toBeNull()
  })

  it('the classified reason and correlation id reach the inbox body, and NEITHER reaches ntfy (D2)', async () => {
    const notify = mkNotify()
    await armAndPage({ notify: notify.fn, telemetry: classifiedFailReader })
    expect(notify.calls.length).toBe(1)

    const items = await openOpsItems('telemetry-read')
    expect(items.length).toBe(1)
    expect(items[0]!.body.reason).toBe('driver-unreachable')
    expect(items[0]!.body.correlation_id).toBe(CLASSIFIED_CORRELATION_ID)

    const payload = notify.calls[0]!.payload as Record<string, unknown>
    expect('reason' in payload).toBe(false)
    expect('correlationId' in payload).toBe(false)
    expect(JSON.stringify(payload)).not.toContain('driver-unreachable')
    expect(JSON.stringify(payload)).not.toContain(CLASSIFIED_CORRELATION_ID)
  })
})

describe('network probe classification (A2.1)', () => {
  it("deliberately-unwired services never page (the 'not-wired' exclusion, PR #280)", async () => {
    const notify = mkNotify()
    const res = await run({
      notify: notify.fn,
      network: async () => netReport([mkNetRecord({ service: 'redis', verdict: 'not-wired' })]),
    })
    expect(res.conditions['probe-network']).toBeUndefined()
    expect(notify.calls.length).toBe(0)
  })

  it('on an install with public addresses, a public answer never pages and a dead service does', async () => {
    const vault = { service: 'keyVault', category: 'data-plane' as const, expectPrivate: false }
    const quiet = await run({ notify: mkNotify().fn, network: async () => netReport([mkNetRecord({ ...vault, verdict: 'public-ok' })]) })
    expect(quiet.conditions['probe-network']).toBeUndefined()
    const dead = await armAndPage({
      notify: mkNotify().fn,
      network: async () => netReport([mkNetRecord({ ...vault, verdict: 'unreachable' })]),
    })
    expect(dead.conditions['probe-network']).toEqual({ severity: 'critical', reason: 'hosts-failing', count: 1 })
  })

  it('an expectPrivate failure pages critical with the failing-record count; public references do not', async () => {
    const notify = mkNotify()
    const over = {
      notify: notify.fn,
      network: async () =>
        netReport([
          mkNetRecord({ verdict: 'dns-public-zone-not-linked' }),
          mkNetRecord({ service: 'api.loganalytics.io', expectPrivate: false, verdict: 'unreachable' }),
        ]),
    }
    const res = await armAndPage(over)
    expect(res.conditions['probe-network']).toEqual({ severity: 'critical', reason: 'hosts-failing', count: 1 })
    expect(notify.calls.length).toBe(1)
  })
})

describe('post-notify write ordering: saveState before best-effort audit/inbox', () => {
  async function installAuditReject(): Promise<void> {
    await t.client`
      CREATE OR REPLACE FUNCTION ops_test_audit_reject() RETURNS trigger AS $fn$
      BEGIN RAISE EXCEPTION 'audit rejected (test fixture)'; END $fn$ LANGUAGE plpgsql`
    await t.client`
      CREATE TRIGGER ops_test_audit_reject BEFORE INSERT ON audit_event
      FOR EACH ROW WHEN (NEW.event_type LIKE 'ops-alert-%')
      EXECUTE FUNCTION ops_test_audit_reject()`
  }
  async function removeAuditReject(): Promise<void> {
    await t.client`DROP TRIGGER IF EXISTS ops_test_audit_reject ON audit_event`
    await t.client`DROP FUNCTION IF EXISTS ops_test_audit_reject()`
  }

  it('an audit failure never costs the delivered marker: one page, no duplicate next tick, other keys still evaluated', async () => {
    const notify = mkNotify()
    const deliveredBefore = await auditCount('ops-alert-delivered', 'telemetry-read')

    await run({ notify: notify.fn, telemetry: failReader })
    expect(notify.calls.length).toBe(0)

    await insertRun('ft-other', 'failure', NOW.getTime() - 10 * MIN)
    await insertRun('ft-other', 'failure', NOW.getTime() - 25 * MIN)
    const other = { name: 'ft-other', recommendedCron: '*/15 * * * *' }
    await installAuditReject()
    const at2 = new Date(NOW.getTime() + 15 * MIN)
    try {
      const res = await run({ notify: notify.fn, telemetry: failReader, at: at2, workers: [other] })
      expect(res.sent).toBe(1)
      expect(notify.calls.length).toBe(1)
      expect(notify.calls[0]!.payload.condition).toBe('telemetry-read')
      expect(await kvState('telemetry-read')).toMatchObject({ delivered: true, lastSentAtMs: at2.getTime() })
      expect(await auditCount('ops-alert-delivered', 'telemetry-read')).toBe(deliveredBefore)
      expect(await kvState('worker:ft-other')).toMatchObject({ delivered: false, activeRuns: 1 })

      const res2 = await run({
        notify: notify.fn,
        telemetry: failReader,
        at: new Date(NOW.getTime() + 30 * MIN),
        workers: [other],
      })
      expect(res2.sent).toBe(0)
      expect(res2.suppressed).toBe(1)
      expect(notify.calls.length).toBe(1)
    } finally {
      await removeAuditReject()
    }
  })

  it('a failed inbox-resolve on recovery keeps the state row: recovery re-sends next tick and the resolve retries', async () => {
    const notify = mkNotify()
    await armAndPage({ notify: notify.fn, telemetry: failReader })
    await run({ notify: notify.fn, at: new Date(NOW.getTime() + 30 * MIN) })
    await t.client`
      CREATE OR REPLACE FUNCTION ops_test_resolve_reject() RETURNS trigger AS $fn$
      BEGIN RAISE EXCEPTION 'resolve rejected (test fixture)'; END $fn$ LANGUAGE plpgsql`
    await t.client`
      CREATE TRIGGER ops_test_resolve_reject BEFORE UPDATE ON alert_condition
      FOR EACH ROW WHEN (NEW.cleared_at IS NOT NULL AND NEW.kind = 'ops-alert')
      EXECUTE FUNCTION ops_test_resolve_reject()`
    try {
      const res = await run({ notify: notify.fn, at: new Date(NOW.getTime() + 45 * MIN) })
      expect(notify.calls.length).toBe(2)
      expect(notify.calls[1]!.kind).toBe('recovered')
      expect(res.keyErrors).toBe(1)
      expect(res.statesDeleted).toBe(0)
      expect(await kvState('telemetry-read')).not.toBeNull()
      expect((await openOpsItems('telemetry-read')).length).toBe(1)
    } finally {
      await t.client`DROP TRIGGER IF EXISTS ops_test_resolve_reject ON alert_condition`
      await t.client`DROP FUNCTION IF EXISTS ops_test_resolve_reject()`
    }

    const retried = await run({ notify: notify.fn, at: new Date(NOW.getTime() + 60 * MIN) })
    expect(retried.recoveries).toBe(1)
    expect(notify.calls.length).toBe(3)
    expect(notify.calls[2]!.kind).toBe('recovered')
    expect(await kvState('telemetry-read')).toBeNull()
    expect((await openOpsItems('telemetry-read')).length).toBe(0)
  })
})

describe('persisted kv rows are validated before entering the state machine (ar-H9)', () => {
  it('a hostile key and a malformed state never reach ntfy; the rows are removed; the run completes', async () => {
    const notify = mkNotify()
    const hostileKey = 'https://evil.example/leak#topic'
    const wellFormed = JSON.stringify({
      severity: 'critical',
      activeRuns: 3,
      delivered: true,
      lastSentAtMs: NOW.getTime() - 8 * HOUR,
      clearRuns: 1,
    })
    await t.client`
      INSERT INTO kv_store (mount, key, value, expires_at, updated_at)
      VALUES ('ops-alert', ${hostileKey}, ${wellFormed}, NULL, now())`
    await t.client`
      INSERT INTO kv_store (mount, key, value, expires_at, updated_at)
      VALUES ('ops-alert', 'telemetry-read', '{"severity":"bogus"}', NULL, now())`

    const res = await run({ notify: notify.fn })
    expect(notify.calls.length).toBe(0)
    expect(await kvCount()).toBe(0)
    expect(res.keyErrors).toBe(0)
  })
})

describe('every raised severity carries a reason (D1)', () => {
  it('EVERY condition the evaluator can raise, in one run, names why — none is bare', async () => {
    const notify = mkNotify()
    const fleet = ['d1-a', 'd1-b', 'd1-c', 'd1-d'].map((name) => ({ name, recommendedCron: '*/15 * * * *' }))
    for (const w of fleet) {
      await insertRun(w.name, 'failure', NOW.getTime() - 10 * MIN)
      await insertRun(w.name, 'failure', NOW.getTime() - 25 * MIN)
    }
    await seedFleetEmit(NOW.getTime() - 10 * MIN)
    for (const agoMin of [5, 35, 65, 95]) {
      await t.client`
        INSERT INTO worker_run (worker_name, status, started_at, finished_at, rows_affected, result)
        VALUES ('azure-monitor-read', 'success',
                ${new Date(NOW.getTime() - agoMin * MIN).toISOString()}::timestamptz,
                ${new Date(NOW.getTime() - agoMin * MIN).toISOString()}::timestamptz,
                0, '{"sessionsProcessed":5,"attributionRowsWritten":0,"errors":0,"newEventsSeen":5,"sourceCoverage":{"status":"rows-arrived","rowsReceived":42}}'::jsonb)
      `
    }
    await insertTimedRun('d1-slow', 'success', NOW.getTime() - 5 * MIN, 190_000)
    await insertTimedRun('d1-slow', 'success', NOW.getTime() - 65 * MIN, 185_000)
    const res = await run({
      notify: notify.fn,
      telemetry: classifiedFailReader,
      network: async () => netReport([mkNetRecord({ verdict: 'unreachable' })]),
      ingestion: ingestionMb(1_900),
      workers: [...fleet, { name: 'd1-slow', recommendedCron: '0 * * * *' }],
      thresholds: { fleetThreshold: 4 },
    })

    expect(Object.keys(res.conditions).sort()).toEqual(
      [
        'attribution-stall',
        'probe-network',
        'telemetry-cap',
        'telemetry-read',
        'worker-duration',
        'worker-fleet',
        ...fleet.map((w) => `worker:${w.name}`),
      ].sort(),
    )
    for (const [key, observed] of Object.entries(res.conditions)) {
      expect(observed.severity, key).toBeDefined()
      expect(
        isOpsAlertReason(observed.reason),
        `condition '${key}' recorded reason ${JSON.stringify(observed.reason)}`,
      ).toBe(true)
    }
    expect(res.conditions['telemetry-read']!.reason).toBe('driver-unreachable')
    expect(res.conditions['probe-network']!.reason).toBe('hosts-failing')
    expect(res.conditions['attribution-stall']!.reason).toBe('source-backlog')
    expect(res.conditions['worker-fleet']!.reason).toBe('workers-failing')
    expect(res.conditions['worker:d1-a']!.reason).toBe('worker-failing')
    expect(res.conditions['worker-duration']!.reason).toBe('near-dispatch-budget')
    expect(res.conditions['telemetry-cap']!.reason).toBe('ingestion-near-cap')
    expect(res.conditions['channel-test']).toBeUndefined()
    expect(isOpsAlertReason('manual-test')).toBe(true)
  })
})

describe('per-tick notify budget (MAX_NOTIFY_PER_TICK)', () => {
  it('a burst of WARNINGS never consumes the push budget, so it cannot defer a critical', async () => {
    const notify = mkNotify()
    const fleet = Array.from({ length: 11 }, (_, i) => ({
      name: `bud-${String(i).padStart(2, '0')}`,
      recommendedCron: '*/15 * * * *',
    }))
    for (const w of fleet) {
      await insertRun(w.name, 'failure', NOW.getTime() - 10 * MIN)
      await insertRun(w.name, 'failure', NOW.getTime() - 25 * MIN)
    }

    const over = {
      notify: notify.fn,
      workers: fleet,
      telemetry: failReader,
      thresholds: { fleetThreshold: 99 },
    }
    const res1 = await run(over)
    expect(res1.sent).toBe(0)
    expect(notify.calls.length).toBe(0)

    const res2 = await run({ ...over, at: new Date(NOW.getTime() + 15 * MIN) })
    expect(res2.sent, 'the critical went out').toBe(1)
    expect(res2.suppressed, 'the eleven warnings were announced, not pushed').toBe(11)
    expect(res2.notifyDeferred, 'nothing was deferred — warnings cost no budget').toBe(0)
    expect(notify.calls.length).toBe(1)
    expect(notify.calls[0]!.payload.condition).toBe('telemetry-read')
    expect(await kvState('telemetry-read')).toMatchObject({ delivered: true })
  })
})

describe('an indeterminate lane freezes its keys (A3)', () => {
  it('a stall-lane failure leaves the active attribution-stall key untouched: no reminder, no recovery, no persist', async () => {
    const notify = mkNotify()
    await seedFleetEmit(NOW.getTime() - 10 * MIN)
    for (const agoMin of [5, 35, 65, 95]) {
      await t.client`
        INSERT INTO worker_run (worker_name, status, started_at, finished_at, rows_affected, result)
        VALUES ('azure-monitor-read', 'success',
                ${new Date(NOW.getTime() - agoMin * MIN).toISOString()}::timestamptz,
                ${new Date(NOW.getTime() - agoMin * MIN).toISOString()}::timestamptz,
                0, '{"sessionsProcessed":5,"attributionRowsWritten":0,"errors":0,"newEventsSeen":5,"sourceCoverage":{"status":"rows-arrived","rowsReceived":42}}'::jsonb)
      `
    }

    const res1 = await armAndPage({ notify: notify.fn })
    expect(res1.sent).toBe(1)
    const stateAfterDelivery = await kvState('attribution-stall')
    expect(stateAfterDelivery).toMatchObject({ delivered: true })

    const res2 = await run({
      notify: notify.fn,
      at: new Date(NOW.getTime() + 15 * MIN + 7 * HOUR),
      stallLoaders: {
        readerRuns: async () => {
          throw new Error('injected stall-lane failure')
        },
      },
    })
    expect(res2.indeterminate).toContain('stall')
    expect(res2.sent).toBe(0)
    expect(res2.reminders).toBe(0)
    expect(res2.recoveries).toBe(0)
    expect(res2.statesPersisted).toBe(0)
    expect(res2.statesDeleted).toBe(0)
    expect(notify.calls.length).toBe(1)
    expect(await kvState('attribution-stall')).toEqual(stateAfterDelivery)
  })
})

describe('the duration lane cannot blind the fleet lane', () => {
  const fleet = ['ft-a', 'ft-b', 'ft-c', 'ft-d'].map((name) => ({ name, recommendedCron: '*/15 * * * *' }))
  const throwing = async (): Promise<string[]> => {
    throw new Error('injected duration-lane failure')
  }
  const at = (min: number) => new Date(NOW.getTime() + min * MIN)

  it('a THROWING duration read: worker-fleet still raises, pages, and recovers', async () => {
    const notify = mkNotify()
    for (const w of fleet) {
      await insertRun(w.name, 'failure', NOW.getTime() - 10 * MIN)
      await insertRun(w.name, 'failure', NOW.getTime() - 25 * MIN)
    }
    const over = { notify: notify.fn, workers: fleet, thresholds: { fleetThreshold: 4 }, durationEvaluator: throwing }
    const res1 = await run(over)
    expect(res1.indeterminate).toEqual(['duration'])
    expect(res1.conditions['worker-fleet']).toMatchObject({ severity: 'critical', count: 4 })
    const res2 = await run({ ...over, at: pagedAt(over) })
    expect(res2.sent).toBe(1)

    await t.client`DELETE FROM worker_run`
    await run({ ...over, at: at(30) })
    const res4 = await run({ ...over, at: at(45) })
    expect(res4.recoveries).toBe(1)
    expect(notify.calls.map((c) => c.kind)).toEqual(['alert', 'recovered'])
  })

  it('a HUNG duration read times out alone: the fleet verdict is reached on the same tick', async () => {
    const notify = mkNotify()
    for (const w of fleet) {
      await insertRun(w.name, 'failure', NOW.getTime() - 10 * MIN)
      await insertRun(w.name, 'failure', NOW.getTime() - 25 * MIN)
    }
    const res = await run({
      notify: notify.fn,
      workers: fleet,
      thresholds: { fleetThreshold: 4 },
      probeTimeoutMs: 2_000,
      durationEvaluator: () => new Promise<string[]>(() => {}),
    })
    expect(res.indeterminate).toEqual(['duration'])
    expect(res.conditions['worker-fleet']).toMatchObject({ severity: 'critical', count: 4 })
  })
})

describe('worker-duration: two consecutive runs near or over the dispatch budget (scaling plan 0.3)', () => {
  const hourly = [{ name: 'slow-w', recommendedCron: '0 * * * *' }]
  const NEAR = 165_000
  const OVER = 205_000
  const OK = 30_000

  it('holds when the two latest measured runs are near and over, as a warning: inbox, never the phone', async () => {
    const notify = mkNotify()
    await insertTimedRun('slow-w', 'success', NOW.getTime() - 10 * MIN, NEAR)
    await insertTimedRun('slow-w', 'failure', NOW.getTime() - 70 * MIN, OVER)

    const res1 = await run({ notify: notify.fn, workers: hourly })
    expect(res1.conditions['worker-duration']).toEqual({ severity: 'warning', reason: 'near-dispatch-budget', count: 1 })

    const res2 = await run({ notify: notify.fn, workers: hourly, at: pagedAt({ notify: notify.fn }) })
    expect(res2.suppressed).toBe(1)
    expect(notify.calls.length, 'a warning never pushes').toBe(0)
    expect(await kvState('worker-duration')).toMatchObject({ severity: 'warning', delivered: true })
    const items = await openOpsItems('worker-duration')
    expect(items).toHaveLength(1)
    expect(items[0]!.severity).toBe('warning')
    expect(items[0]!.body).toMatchObject({ reason: 'near-dispatch-budget', count: 1 })
  })

  it('does not hold on ONE near run', async () => {
    const notify = mkNotify()
    await insertTimedRun('slow-w', 'success', NOW.getTime() - 10 * MIN, NEAR)
    const res = await run({ notify: notify.fn, workers: hourly })
    expect(res.conditions['worker-duration']).toBeUndefined()
  })

  it('does not hold when the LATEST run is ok, however slow the ones before it', async () => {
    const notify = mkNotify()
    await insertTimedRun('slow-w', 'success', NOW.getTime() - 10 * MIN, OK)
    await insertTimedRun('slow-w', 'success', NOW.getTime() - 70 * MIN, OVER)
    await insertTimedRun('slow-w', 'success', NOW.getTime() - 130 * MIN, OVER)
    const res = await run({ notify: notify.fn, workers: hourly })
    expect(res.conditions['worker-duration']).toBeUndefined()
  })

  it('skips runs with no recorded duration and running rows, and pairs the two measured ones', async () => {
    const notify = mkNotify()
    await insertTimedRun('slow-w', 'running', NOW.getTime() - 2 * MIN, null)
    await insertTimedRun('slow-w', 'failure', NOW.getTime() - 10 * MIN, null)
    await insertTimedRun('slow-w', 'success', NOW.getTime() - 70 * MIN, NEAR)
    await insertTimedRun('slow-w', 'success', NOW.getTime() - 130 * MIN, NEAR)
    const res = await run({ notify: notify.fn, workers: hourly })
    expect(res.conditions['worker-duration']).toMatchObject({ count: 1 })
  })

  it('counts each holding worker once, and ignores a worker outside the evaluated fleet', async () => {
    const notify = mkNotify()
    for (const w of ['slow-a', 'slow-b', 'not-in-fleet']) {
      await insertTimedRun(w, 'success', NOW.getTime() - 10 * MIN, OVER)
      await insertTimedRun(w, 'success', NOW.getTime() - 70 * MIN, NEAR)
    }
    const res = await run({
      notify: notify.fn,
      workers: [
        { name: 'slow-a', recommendedCron: '0 * * * *' },
        { name: 'slow-b', recommendedCron: '0 * * * *' },
      ],
    })
    expect(res.conditions['worker-duration']).toMatchObject({ count: 2 })
  })
})

describe('telemetry-cap: billable ingestion against the workspace daily cap (scaling plan 0.5)', () => {
  it('holds at 80% of the cap as a CRITICAL that pages, with the percent as its count', async () => {
    const notify = mkNotify()
    const over = { notify: notify.fn, ingestion: ingestionMb(1_600) }
    const res1 = await run(over)
    expect(res1.conditions['telemetry-cap']).toEqual({ severity: 'critical', reason: 'ingestion-near-cap', count: 80 })
    expect(res1.telemetryIngestion).toEqual({ megabytesLast24h: 1_600, capGb: CAP_GB })
    const res2 = await run({ ...over, at: pagedAt(over) })
    expect(res2.sent).toBe(1)
    expect(notify.calls[0]!.payload).toMatchObject({ severity: 'critical', condition: 'telemetry-cap', count: 80 })
  })

  it('does not hold just under 80%', async () => {
    const notify = mkNotify()
    const res = await run({ notify: notify.fn, ingestion: ingestionMb(1_599.9) })
    expect(res.conditions['telemetry-cap']).toBeUndefined()
    expect(res.indeterminate).not.toContain('telemetry-cap')
  })

  it.each([
    ['a read with no number', { ingestion: ingestionMb(null) }],
    ['a read that throws', { ingestion: async (): Promise<IngestionLast24h> => { throw new Error('injected') } }],
    ['an unsupported reader', { ingestion: async (): Promise<IngestionLast24h> => ({ megabytes: null, kind: 'local', latencyMs: 0, error: 'unsupported' }) }],
    ['no cap configured', { capGb: null }],
  ])('%s is indeterminate: never zero, never a cleared condition', async (_label, lane) => {
    const notify = mkNotify()
    const held = { notify: notify.fn, ingestion: ingestionMb(1_900) }
    await armAndPage(held)
    const delivered = await kvState('telemetry-cap')
    expect(delivered).toMatchObject({ delivered: true, severity: 'critical' })

    for (const later of [45, 60]) {
      const res = await run({ notify: notify.fn, at: new Date(NOW.getTime() + later * MIN), ...lane })
      expect(res.indeterminate).toContain('telemetry-cap')
      expect(res.conditions['telemetry-cap']).toBeUndefined()
      expect(res.recoveries).toBe(0)
    }
    expect(await kvState('telemetry-cap')).toEqual(delivered)
    expect(notify.calls.map((c) => c.kind)).toEqual(['alert'])
  })
})
