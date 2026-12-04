// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { runReadPathHealth } from '../../../server/workers/read-path-health'
import * as schema from '../../../drizzle/schema'
import { alertKind, countsForViewer } from '../../../server/alerts'
import { withRlsContext, type RlsContext } from '../../../server/db/rls'

let t: TestDb
let regionId: string
let buId: string
let adminId: string
let regionAdminId: string

const NOW = new Date('2026-06-20T12:00:00Z')
const MIN = 60 * 1000

beforeAll(async () => {
  t = await startTestDb()
  const [region] = await t.db.insert(schema.region).values({ code: 'rph', displayName: 'RPH' }).returning()
  regionId = region!.id
  const [bu] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'rph.svc', code: 'rph-svc', displayName: 'RPH Services', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  buId = bu!.id
  const [admin] = await t.db
    .insert(schema.teammate)
    .values({
      entraOid: `oid-rph-admin-${randomUUID().slice(0, 8)}`,
      email: `admin.${randomUUID().slice(0, 8)}@example.com`,
      regionId,
      orgUnitId: buId,
      role: 'platform-admin',
      isActive: true,
    })
    .returning({ id: schema.teammate.id })
  adminId = admin!.id
  const [regionAdmin] = await t.db
    .insert(schema.teammate)
    .values({
      entraOid: `oid-rph-radmin-${randomUUID().slice(0, 8)}`,
      email: `radmin.${randomUUID().slice(0, 8)}@example.com`,
      regionId,
      orgUnitId: buId,
      role: 'admin',
      isActive: true,
    })
    .returning({ id: schema.teammate.id })
  regionAdminId = regionAdmin!.id
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

async function resetLedger(): Promise<void> {
  await t.client`DELETE FROM worker_run WHERE worker_name = 'azure-monitor-read'`
  await t.client`DELETE FROM attribution_record`
  await t.client`DELETE FROM instance_attestation`
  await t.client`DELETE FROM inbox_item WHERE category = 'read-path-stale'`
  await t.client`DELETE FROM alert_condition WHERE kind = 'read-path-stale'`
}

async function insertReaderRun(opts: {
  status?: string
  startedAtMs: number
  rowsAffected?: number | null
  sessionsProcessed?: number
  errors?: number
  scoped?: boolean
  sourceCoverage?: 'rows-arrived' | 'no-usage-waiting' | 'no-rows' | 'unknown' | null
  usageNewestAtMs?: number
}): Promise<void> {
  const started = new Date(opts.startedAtMs).toISOString()
  const coverage = opts.sourceCoverage === undefined ? 'rows-arrived' : opts.sourceCoverage
  const result = JSON.stringify({
    sessionsProcessed: opts.sessionsProcessed ?? 5,
    attributionRowsWritten: opts.rowsAffected ?? 0,
    errors: opts.errors ?? 0,
    newEventsSeen: 5,
    ...(coverage === null
      ? {}
      : {
          sourceCoverage: {
            status: coverage,
            rowsReceived:
              coverage === 'rows-arrived' || coverage === 'no-usage-waiting' ? 42 : coverage === 'no-rows' ? 0 : null,
            ...(coverage === 'no-usage-waiting'
              ? { usageArrival: { records: 42, settledUsageRecords: 0, newestSettledUsageAt: null } }
              : {}),
            ...(opts.usageNewestAtMs === undefined
              ? {}
              : {
                  usageArrival: {
                    records: 42,
                    settledUsageRecords: 2,
                    newestSettledUsageAt: new Date(opts.usageNewestAtMs).toISOString(),
                  },
                }),
          },
        }),
    ...(opts.scoped === undefined ? {} : { scoped: opts.scoped }),
  })
  await t.client`
    INSERT INTO worker_run (worker_name, status, started_at, finished_at, rows_affected, result)
    VALUES ('azure-monitor-read', ${opts.status ?? 'success'}, ${started}::timestamptz,
            ${started}::timestamptz, ${opts.rowsAffected ?? null}, ${result}::jsonb)
  `
}

async function seedFleetEmit(bearerAtMs: number): Promise<void> {
  const instanceId = randomUUID()
  await t.db.insert(schema.instanceAttestation).values({
    instanceId,
    principalOid: `oid-${instanceId}`,
    teammateId: adminId,
    projectCodeHash: `h-${instanceId.slice(0, 8)}`,
    rawProjectCode: 'RPH',
    tool: 'claude-code',
    sessionTokenHash: `tok-${instanceId}`,
    tsStart: new Date(bearerAtMs - MIN),
    lastBearerAt: new Date(bearerAtMs),
    regionId,
    orgUnitId: buId,
    costOwningUnitId: buId,
  })
}

async function openAlerts(): Promise<number> {
  const rows = await t.client<{ c: string }[]>`
    SELECT COUNT(*)::text AS c FROM alert_condition
     WHERE kind = 'read-path-stale' AND cleared_at IS NULL`
  return Number(rows[0]!.c)
}

async function countsFor(teammateId: string, role: RlsContext['userRole']) {
  return withRlsContext(t.db, { userTeammateId: teammateId, userRole: role, userRegionId: '', userOrgPath: '' }, (tx) =>
    countsForViewer(tx),
  )
}

describe('runReadPathHealth — STALL (reader dead, fleet still emitting)', () => {
  it('opens ONE urgent condition counted for platform admins; then is idempotent; then clears on recovery', async () => {
    await resetLedger()
    await seedFleetEmit(NOW.getTime() - 5 * MIN)

    await insertReaderRun({ startedAtMs: NOW.getTime() - 2 * MIN, rowsAffected: 0 })
    await insertReaderRun({ startedAtMs: NOW.getTime() - 17 * MIN, rowsAffected: 0 })
    await insertReaderRun({ startedAtMs: NOW.getTime() - 32 * MIN, rowsAffected: 0 })

    const first = await runReadPathHealth(t.db, { now: NOW })
    expect(first.reason).toBe('stall')
    expect(first.alertsDispatched).toBe(1)

    const rows = await t.client<{ subject_key: string; facts: { reason: string; worker: string; line: string } }[]>`
      SELECT subject_key, facts FROM alert_condition WHERE kind = 'read-path-stale' AND cleared_at IS NULL`
    expect(rows.length).toBe(1)
    expect(rows[0]!.subject_key).toBe('read-path')
    expect(rows[0]!.facts.reason).toBe('stall')
    expect(rows[0]!.facts.worker).toBe('azure-monitor-read')
    expect(rows[0]!.facts.line).toBe('TokenScope has stopped reading the usage devices send')
    expect(alertKind('read-path-stale').severity).toBe('urgent')
    expect((await countsFor(adminId, 'global-finops'))['admin-diagnostics']).toBe(1)
    expect((await countsFor(regionAdminId, 'admin'))['admin-diagnostics']).toBeUndefined()
    const [inbox] = await t.client<{ n: string }[]>`SELECT COUNT(*)::text AS n FROM inbox_item WHERE category = 'read-path-stale'`
    expect(Number(inbox!.n)).toBe(0)

    const second = await runReadPathHealth(t.db, { now: NOW })
    expect(second.alertsDispatched).toBe(0)
    expect(second.skippedExisting).toBe(1)
    expect(await openAlerts()).toBe(1)

    await insertReaderRun({ startedAtMs: NOW.getTime() - 1 * MIN, rowsAffected: 42 })
    const third = await runReadPathHealth(t.db, { now: NOW })
    expect(third.reason).toBeNull()
    expect(third.autoResolved).toBe(1)
    expect(await openAlerts()).toBe(0)
  })

  it('HIGH regression: a SUSTAINED zero-write outage stays alerted and does NOT auto-resolve', async () => {
    await resetLedger()
    await seedFleetEmit(NOW.getTime() - 10 * MIN)

    await insertReaderRun({ startedAtMs: NOW.getTime() - 5 * MIN, rowsAffected: 0 })
    await insertReaderRun({ startedAtMs: NOW.getTime() - 20 * MIN, rowsAffected: 0 })
    await insertReaderRun({ startedAtMs: NOW.getTime() - 35 * MIN, rowsAffected: 0 })
    await insertReaderRun({ startedAtMs: NOW.getTime() - 3 * 60 * MIN, rowsAffected: 0 })

    const first = await runReadPathHealth(t.db, { now: NOW })
    expect(first.reason).toBe('stall')
    expect(first.alertsDispatched).toBe(1)
    expect(await openAlerts()).toBe(1)

    const second = await runReadPathHealth(t.db, { now: NOW })
    expect(second.reason).toBe('stall')
    expect(second.autoResolved).toBe(0)
    expect(second.skippedExisting).toBe(1)
    expect(await openAlerts()).toBe(1)
  })

  it('an in-flight run does not break the zero-write streak', async () => {
    await resetLedger()
    await seedFleetEmit(NOW.getTime() - 10 * MIN)
    await insertReaderRun({ startedAtMs: NOW.getTime() - 5 * MIN, rowsAffected: 0 })
    await insertReaderRun({ startedAtMs: NOW.getTime() - 20 * MIN, rowsAffected: 0 })
    await insertReaderRun({ startedAtMs: NOW.getTime() - 35 * MIN, rowsAffected: 0 })
    await t.client`
      INSERT INTO worker_run (worker_name, status, started_at)
      VALUES ('azure-monitor-read', 'running', ${new Date(NOW.getTime() - 30 * 1000).toISOString()}::timestamptz)`

    const res = await runReadPathHealth(t.db, { now: NOW })

    expect(res.reason).toBe('stall')
    expect(res.alertsDispatched).toBe(1)
  })

  it('HIGH regression: a SCOPED recovery batch must not mask (or auto-resolve) a live outage', async () => {
    await resetLedger()
    await seedFleetEmit(NOW.getTime() - 10 * MIN)

    await insertReaderRun({ startedAtMs: NOW.getTime() - 5 * MIN, rowsAffected: 0 })
    await insertReaderRun({ startedAtMs: NOW.getTime() - 20 * MIN, rowsAffected: 0 })
    await insertReaderRun({ startedAtMs: NOW.getTime() - 35 * MIN, rowsAffected: 0 })

    const first = await runReadPathHealth(t.db, { now: NOW })
    expect(first.reason).toBe('stall')
    expect(await openAlerts()).toBe(1)

    await insertReaderRun({ startedAtMs: NOW.getTime() - 2 * MIN, rowsAffected: 900, scoped: true })
    await insertReaderRun({ startedAtMs: NOW.getTime() - 1 * MIN, rowsAffected: 850, scoped: true })

    const second = await runReadPathHealth(t.db, { now: NOW })
    expect(second.reason).toBe('stall')
    expect(second.autoResolved).toBe(0)
    expect(await openAlerts()).toBe(1)

    await t.client`
      INSERT INTO worker_run (worker_name, status, started_at)
      VALUES ('azure-monitor-read', 'running', ${new Date(NOW.getTime() - 30 * 1000).toISOString()}::timestamptz)`
    const third = await runReadPathHealth(t.db, { now: NOW })
    expect(third.reason).toBe('stall')
    expect(third.autoResolved).toBe(0)
    expect(await openAlerts()).toBe(1)
  })
})

describe('runReadPathHealth — ALL-FAULT', () => {
  it('alerts when the latest run errored on every session it processed', async () => {
    await resetLedger()
    await insertReaderRun({ startedAtMs: NOW.getTime() - 2 * MIN, rowsAffected: 0, sessionsProcessed: 4, errors: 4 })

    const res = await runReadPathHealth(t.db, { now: NOW })
    expect(res.reason).toBe('all-fault')
    expect(res.alertsDispatched).toBe(1)
    expect(await openAlerts()).toBe(1)
  })
})

describe('runReadPathHealth — NO-SUCCESS', () => {
  it('alerts when every recent run failed (no success within 30 min)', async () => {
    await resetLedger()
    await insertReaderRun({ status: 'failure', startedAtMs: NOW.getTime() - 2 * MIN, rowsAffected: null })
    await insertReaderRun({ status: 'failure', startedAtMs: NOW.getTime() - 17 * MIN, rowsAffected: null })

    const res = await runReadPathHealth(t.db, { now: NOW })
    expect(res.reason).toBe('no-success')
    expect(res.alertsDispatched).toBe(1)
  })
})

describe('runReadPathHealth — rows that are not token usage (issue 694)', () => {
  it('a zero-write streak whose runs recorded that no usage was waiting raises nothing, with the fleet minting', async () => {
    await resetLedger()
    await seedFleetEmit(NOW.getTime() - 5 * MIN)
    for (let i = 0; i < 7; i += 1) {
      await insertReaderRun({
        startedAtMs: NOW.getTime() - (5 + 5 * i) * MIN,
        rowsAffected: 0,
        sessionsProcessed: 20,
        sourceCoverage: 'no-usage-waiting',
      })
    }
    await insertReaderRun({ startedAtMs: NOW.getTime() - 40 * MIN, rowsAffected: 32 })

    const res = await runReadPathHealth(t.db, { now: NOW })
    expect(res.reason).toBeNull()
    expect(res.alertsDispatched).toBe(0)
    expect(await openAlerts()).toBe(0)
  })

  it('the same streak with usage waiting in one run still raises the alert', async () => {
    await resetLedger()
    await seedFleetEmit(NOW.getTime() - 5 * MIN)
    for (let i = 0; i < 7; i += 1) {
      await insertReaderRun({
        startedAtMs: NOW.getTime() - (5 + 5 * i) * MIN,
        rowsAffected: 0,
        sessionsProcessed: 20,
        sourceCoverage: i === 2 ? 'rows-arrived' : 'no-usage-waiting',
      })
    }
    await insertReaderRun({ startedAtMs: NOW.getTime() - 40 * MIN, rowsAffected: 32 })

    const res = await runReadPathHealth(t.db, { now: NOW })
    expect(res.reason).toBe('stall')
    expect(res.alertsDispatched).toBe(1)
  })
})

describe('runReadPathHealth — usage that arrived after the last landing (issue 694)', () => {
  async function stuckAfterLanding(usageReadableAfterLandingMs: number): Promise<void> {
    await resetLedger()
    await seedFleetEmit(NOW.getTime() - 5 * MIN)
    const landing = NOW.getTime() - 25 * MIN
    for (const ago of [0, 5, 20]) {
      await insertReaderRun({ startedAtMs: NOW.getTime() - ago * MIN, rowsAffected: 0, sourceCoverage: 'no-usage-waiting' })
    }
    for (const ago of [10, 15]) {
      await insertReaderRun({
        startedAtMs: NOW.getTime() - ago * MIN,
        rowsAffected: 0,
        sourceCoverage: 'rows-arrived',
        usageNewestAtMs: landing + usageReadableAfterLandingMs,
      })
    }
    await insertReaderRun({ startedAtMs: landing, rowsAffected: 32 })
  }

  it('raises the alert when the waiting usage became readable after the landing finished', async () => {
    await stuckAfterLanding(1 * MIN)
    const res = await runReadPathHealth(t.db, { now: NOW })
    expect(res.reason).toBe('stall')
    expect(res.alertsDispatched).toBe(1)
  })

  it('raises nothing when it became readable before the landing finished', async () => {
    await stuckAfterLanding(-1 * MIN)
    const res = await runReadPathHealth(t.db, { now: NOW })
    expect(res.reason).toBeNull()
    expect(await openAlerts()).toBe(0)
  })
})

describe('runReadPathHealth — healthy', () => {
  it('never alerts, and resolves nothing, when the read path is landing rows', async () => {
    await resetLedger()
    await seedFleetEmit(NOW.getTime() - 5 * MIN)
    await insertReaderRun({ startedAtMs: NOW.getTime() - 2 * MIN, rowsAffected: 11 })
    await insertReaderRun({ startedAtMs: NOW.getTime() - 17 * MIN, rowsAffected: 9 })

    const res = await runReadPathHealth(t.db, { now: NOW })
    expect(res.reason).toBeNull()
    expect(res.alertsDispatched).toBe(0)
    expect(res.autoResolved).toBe(0)
    expect(await openAlerts()).toBe(0)
  })
})
