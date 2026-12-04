// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import {
  attributionStall,
  opsAlertStallMinutes,
  OPS_ALERT_STALL_MINUTES_DEFAULT,
} from '../../../server/usage/attribution-stall'
import * as schema from '../../../drizzle/schema'

let t: TestDb
let regionId: string
let buId: string
let teammateId: string

const NOW = new Date('2026-06-20T12:00:00Z')
const MIN = 60 * 1000

beforeAll(async () => {
  t = await startTestDb()
  const [region] = await t.db.insert(schema.region).values({ code: 'stall', displayName: 'Stall' }).returning()
  regionId = region!.id
  const [bu] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'stall.svc', code: 'stall-svc', displayName: 'Stall Services', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  buId = bu!.id
  const [tm] = await t.db
    .insert(schema.teammate)
    .values({
      entraOid: `oid-stall-${randomUUID().slice(0, 8)}`,
      email: `stall.${randomUUID().slice(0, 8)}@example.com`,
      regionId,
      orgUnitId: buId,
      role: 'developer',
      isActive: true,
    })
    .returning({ id: schema.teammate.id })
  teammateId = tm!.id
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

afterEach(async () => {
  await t.client`DELETE FROM worker_run WHERE worker_name = 'azure-monitor-read'`
  await t.client`DELETE FROM instance_attestation`
  delete process.env.OPS_ALERT_STALL_MINUTES
})

async function insertReaderRun(opts: {
  status?: string
  startedAtMs: number
  rowsAffected?: number | null
  scoped?: boolean
  sourceCoverage?: 'rows-arrived' | 'no-rows' | 'unknown' | null
}): Promise<void> {
  const started = new Date(opts.startedAtMs).toISOString()
  const coverage = opts.sourceCoverage === undefined ? 'rows-arrived' : opts.sourceCoverage
  const result = JSON.stringify({
    sessionsProcessed: 5,
    attributionRowsWritten: opts.rowsAffected ?? 0,
    errors: 0,
    newEventsSeen: 5,
    ...(coverage === null ? {} : { sourceCoverage: { status: coverage, rowsReceived: coverage === 'rows-arrived' ? 42 : coverage === 'no-rows' ? 0 : null } }),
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
    teammateId,
    projectCodeHash: `h-${instanceId.slice(0, 8)}`,
    rawProjectCode: 'STALL',
    tool: 'claude-code',
    sessionTokenHash: `tok-${instanceId}`,
    tsStart: new Date(bearerAtMs - MIN),
    lastBearerAt: new Date(bearerAtMs),
    regionId,
    orgUnitId: buId,
    costOwningUnitId: buId,
  })
}

async function seedWindowSpanningZeroStreak(
  coverage: 'rows-arrived' | 'no-rows' | 'unknown' = 'rows-arrived',
): Promise<number> {
  const oldestMs = NOW.getTime() - 125 * MIN
  for (const minsAgo of [5, 35, 65, 95, 125]) {
    await insertReaderRun({ startedAtMs: NOW.getTime() - minsAgo * MIN, rowsAffected: 0, sourceCoverage: coverage })
  }
  return oldestMs
}

describe('attributionStall — the stall case', () => {
  it('zero-write streak spanning the window + recent bearer = stall since the streak start', async () => {
    await seedFleetEmit(NOW.getTime() - 10 * MIN)
    const oldestMs = await seedWindowSpanningZeroStreak()

    const stall = await attributionStall(t.db, { now: NOW })
    expect(stall).toEqual({ since: new Date(oldestMs).toISOString() })
  })

  it('scoped recovery batches and an in-flight run do NOT end a live stall', async () => {
    await seedFleetEmit(NOW.getTime() - 10 * MIN)
    const oldestMs = await seedWindowSpanningZeroStreak()
    await insertReaderRun({ startedAtMs: NOW.getTime() - 2 * MIN, rowsAffected: 900, scoped: true })
    await t.client`
      INSERT INTO worker_run (worker_name, status, started_at)
      VALUES ('azure-monitor-read', 'running', ${new Date(NOW.getTime() - 30_000).toISOString()}::timestamptz)
    `

    const stall = await attributionStall(t.db, { now: NOW })
    expect(stall).toEqual({ since: new Date(oldestMs).toISOString() })
  })
})

describe('attributionStall — healthy / unprovable cases are null', () => {
  it('writes present (the newest run landed rows) = null', async () => {
    await seedFleetEmit(NOW.getTime() - 10 * MIN)
    await seedWindowSpanningZeroStreak()
    await insertReaderRun({ startedAtMs: NOW.getTime() - 1 * MIN, rowsAffected: 42 })

    expect(await attributionStall(t.db, { now: NOW })).toBeNull()
  })

  it('idle estate (coverage no-rows) = null, even over a perfect zero streak with no bearer', async () => {
    await seedWindowSpanningZeroStreak('no-rows')
    expect(await attributionStall(t.db, { now: NOW })).toBeNull()
  })

  it('idle estate (coverage no-rows) + a bearer OLDER than the window = null', async () => {
    await seedFleetEmit(NOW.getTime() - 91 * MIN)
    await seedWindowSpanningZeroStreak('no-rows')
    expect(await attributionStall(t.db, { now: NOW })).toBeNull()
  })

  it('a real BACKLOG (coverage rows-arrived) with NO bearer now pages (coverage is primary, §4.4)', async () => {
    const oldestMs = await seedWindowSpanningZeroStreak('rows-arrived')
    expect(await attributionStall(t.db, { now: NOW })).toEqual({ since: new Date(oldestMs).toISOString() })
  })

  it('coverage UNKNOWN falls back to the bearer gate: fresh → stall, stale → null', async () => {
    await seedFleetEmit(NOW.getTime() - 10 * MIN)
    const oldestMs = await seedWindowSpanningZeroStreak('unknown')
    expect(await attributionStall(t.db, { now: NOW })).toEqual({ since: new Date(oldestMs).toISOString() })
    await t.client`DELETE FROM instance_attestation`
    await seedFleetEmit(NOW.getTime() - 3 * 60 * MIN)
    expect(await attributionStall(t.db, { now: NOW })).toBeNull()
  })

  it('a streak YOUNGER than the window = null — §A2.2 is time-integrated, not one tick', async () => {
    await seedFleetEmit(NOW.getTime() - 10 * MIN)
    await insertReaderRun({ startedAtMs: NOW.getTime() - 95 * MIN, rowsAffected: 42 })
    for (const minsAgo of [5, 35, 65]) {
      await insertReaderRun({ startedAtMs: NOW.getTime() - minsAgo * MIN, rowsAffected: 0 })
    }
    expect(await attributionStall(t.db, { now: NOW })).toBeNull()
  })

  it('an unknown outcome (null rows_affected) breaks the streak = null', async () => {
    await seedFleetEmit(NOW.getTime() - 10 * MIN)
    await seedWindowSpanningZeroStreak()
    await insertReaderRun({ status: 'failure', startedAtMs: NOW.getTime() - 1 * MIN, rowsAffected: null })

    expect(await attributionStall(t.db, { now: NOW })).toBeNull()
  })

  it('a streak with NO successful run = null (hard failure is the fleet condition, not a stall)', async () => {
    await seedFleetEmit(NOW.getTime() - 10 * MIN)
    for (const minsAgo of [5, 35, 65, 95, 125]) {
      await insertReaderRun({ status: 'failure', startedAtMs: NOW.getTime() - minsAgo * MIN, rowsAffected: 0 })
    }
    expect(await attributionStall(t.db, { now: NOW })).toBeNull()
  })

  it('an empty ledger = null', async () => {
    await seedFleetEmit(NOW.getTime() - 10 * MIN)
    expect(await attributionStall(t.db, { now: NOW })).toBeNull()
  })
})

describe('OPS_ALERT_STALL_MINUTES — the one shared threshold', () => {
  it('defaults to 90; env overrides at call time; junk falls back', () => {
    expect(OPS_ALERT_STALL_MINUTES_DEFAULT).toBe(90)
    expect(opsAlertStallMinutes()).toBe(90)
    process.env.OPS_ALERT_STALL_MINUTES = '30'
    expect(opsAlertStallMinutes()).toBe(30)
    process.env.OPS_ALERT_STALL_MINUTES = 'not-a-number'
    expect(opsAlertStallMinutes()).toBe(90)
    process.env.OPS_ALERT_STALL_MINUTES = '0'
    expect(opsAlertStallMinutes()).toBe(90)
  })

  it('a tighter env threshold turns a 65-min streak into a stall', async () => {
    await seedFleetEmit(NOW.getTime() - 10 * MIN)
    const oldestMs = NOW.getTime() - 65 * MIN
    for (const minsAgo of [5, 35, 65]) {
      await insertReaderRun({ startedAtMs: NOW.getTime() - minsAgo * MIN, rowsAffected: 0 })
    }

    expect(await attributionStall(t.db, { now: NOW })).toBeNull()
    process.env.OPS_ALERT_STALL_MINUTES = '60'
    expect(await attributionStall(t.db, { now: NOW })).toEqual({
      since: new Date(oldestMs).toISOString(),
    })
  })
})
