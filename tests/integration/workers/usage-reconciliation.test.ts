// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import {
  runUsageReconciliation,
  consecutiveDayWindows,
  ALWAYS_RECONCILED_PRIOR_DAYS,
} from '../../../server/workers/usage-reconciliation'

let t: TestDb
let regionId = ''
let orgUnitId = ''
let teammateId = ''
let instanceId = ''

function daysAgo(n: number): string {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() - n)
  return d.toISOString().slice(0, 10)
}

async function bill(day: string, costUsd: string, writtenAgo?: string): Promise<void> {
  await t.db.insert(schema.actualSpend).values({
    teammateId,
    date: day,
    tool: 'claude-code',
    inputTokens: 0n,
    outputTokens: 0n,
    costUsd,
    source: `api:${randomUUID().slice(0, 8)}`,
  })
  if (writtenAgo) {
    await t.client.unsafe(
      `UPDATE actual_spend SET pulled_at = now() - interval '${writtenAgo}' WHERE date = '${day}'::date`,
    )
  }
}

async function restOfDay(day: string): Promise<number | null> {
  const [row] = await t.client<{ usd: string }[]>`
    SELECT cost_usd::text AS usd FROM unaccounted_usage
     WHERE teammate_id = ${teammateId}::uuid AND day = ${day}::date`
  return row ? Number(row.usd) : null
}

async function successfulRun(ago: string): Promise<void> {
  await t.client.unsafe(
    `INSERT INTO worker_run (worker_name, status, started_at, finished_at)
     VALUES ('usage-reconciliation', 'success', now() - interval '${ago}', now() - interval '${ago}')`,
  )
}

async function fullPassDoneToday(): Promise<void> {
  await t.client`
    INSERT INTO kv_store (mount, key, value) VALUES ('usage-reconciliation', 'full-through', ${daysAgo(0)})
    ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value`
}

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'urw', displayName: 'URW' }).returning()
  regionId = r!.id
  const [ou] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'urw.bu', code: 'urw-bu', displayName: 'URW BU', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  orgUnitId = ou!.id
  const [tm] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-urw', email: 'urw@example.com', regionId, orgUnitId })
    .returning()
  teammateId = tm!.id
  instanceId = randomUUID()
  await t.db.insert(schema.instanceAttestation).values({
    instanceId,
    principalOid: 'oid-urw',
    teammateId,
    projectCodeHash: 'h-urw',
    rawProjectCode: 'URW',
    tool: 'claude-code',
    tsStart: new Date('2026-01-01T00:00:00.000Z'),
    regionId,
    orgUnitId,
  })
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM unaccounted_usage WHERE teammate_id = ${teammateId}::uuid`
  await t.client`DELETE FROM session_quarantine WHERE teammate_id = ${teammateId}::uuid`
  await t.client`DELETE FROM attribution_record WHERE teammate_id = ${teammateId}::uuid`
  await t.client`DELETE FROM actual_spend WHERE teammate_id = ${teammateId}::uuid`
  await t.client`DELETE FROM worker_run WHERE worker_name = 'usage-reconciliation'`
  await t.client`DELETE FROM kv_store WHERE mount = 'usage-reconciliation'`
})

describe('consecutiveDayWindows', () => {
  it('joins consecutive days, splits at a gap, and ignores order and repeats', () => {
    expect(consecutiveDayWindows(['2026-03-02', '2026-02-28', '2026-03-01', '2026-03-05', '2026-03-01'])).toEqual([
      { startDate: '2026-02-28', endDate: '2026-03-02' },
      { startDate: '2026-03-05', endDate: '2026-03-05' },
    ])
    expect(consecutiveDayWindows([])).toEqual([])
  })
})

describe('usage-reconciliation — the once-a-day full pass', () => {
  it('the first run of a UTC day recomputes the whole 35 days and records that it did', async () => {
    await bill(daysAgo(20), '12.00', '2 days')
    const res = await runUsageReconciliation(t.db)
    expect(res.mode).toBe('full')
    expect(res.daysReconciled).toBe(35)
    expect(await restOfDay(daysAgo(20))).toBe(12)
    const [marker] = await t.client<{ value: string }[]>`
      SELECT value FROM kv_store WHERE mount = 'usage-reconciliation' AND key = 'full-through'`
    expect(marker?.value).toBe(daysAgo(0))
  })

  it('with no successful run on record the pass is full, whatever the marker says', async () => {
    await fullPassDoneToday()
    await bill(daysAgo(20), '12.00', '2 days')
    const res = await runUsageReconciliation(t.db)
    expect(res.mode).toBe('full')
    expect(await restOfDay(daysAgo(20))).toBe(12)
  })

  it('a marker from YESTERDAY does not stand in for today', async () => {
    await t.client`INSERT INTO kv_store (mount, key, value)
      VALUES ('usage-reconciliation', 'full-through', ${daysAgo(1)})`
    await successfulRun('10 minutes')
    const res = await runUsageReconciliation(t.db)
    expect(res.mode).toBe('full')
  })
})

describe('usage-reconciliation — every other run recomputes only what changed', () => {
  it('a day whose inputs have not changed since the last run is left alone', async () => {
    await fullPassDoneToday()
    await successfulRun('10 minutes')
    await bill(daysAgo(20), '12.00', '1 hour')
    const res = await runUsageReconciliation(t.db)
    expect(res.mode).toBe('changed')
    expect(res.daysReconciled).toBe(ALWAYS_RECONCILED_PRIOR_DAYS + 1)
    expect(await restOfDay(daysAgo(20))).toBeNull()
  })

  it('a day whose provider data was written since the last run IS recomputed, for that day only', async () => {
    await fullPassDoneToday()
    await successfulRun('10 minutes')
    await bill(daysAgo(20), '12.00', '1 hour')
    await bill(daysAgo(12), '7.00')
    const res = await runUsageReconciliation(t.db)
    expect(res.mode).toBe('changed')
    expect(res.daysReconciled).toBe(ALWAYS_RECONCILED_PRIOR_DAYS + 2)
    expect(await restOfDay(daysAgo(12))).toBe(7)
    expect(await restOfDay(daysAgo(20))).toBeNull()
  })

  it('a write just BEFORE the last run still counts: its transaction may have committed after', async () => {
    await fullPassDoneToday()
    await successfulRun('10 minutes')
    await bill(daysAgo(12), '7.00', '20 minutes')
    const res = await runUsageReconciliation(t.db)
    expect(res.mode).toBe('changed')
    expect(await restOfDay(daysAgo(12))).toBe(7)
  })

  it('new usage from a device on an old day brings that day in', async () => {
    await fullPassDoneToday()
    await successfulRun('10 minutes')
    await bill(daysAgo(9), '10.00', '1 hour')
    expect((await runUsageReconciliation(t.db)).daysReconciled).toBe(ALWAYS_RECONCILED_PRIOR_DAYS + 1)
    expect(await restOfDay(daysAgo(9))).toBeNull()
    await t.db.insert(schema.attributionRecord).values({
      instanceId,
      claudeSessionId: 'sess-urw-late',
      teammateId,
      regionId,
      orgUnitId,
      tool: 'claude-code',
      model: 'opus',
      tokenType: 'output',
      tokens: 1000n,
      costUsd: '4.00',
      fidelityTier: 'tier-1',
      costBasis: 'estimated',
      tsEvent: new Date(`${daysAgo(9)}T12:00:00.000Z`),
      sourceRunId: randomUUID(),
    })
    const res = await runUsageReconciliation(t.db)
    expect(res.daysReconciled).toBe(ALWAYS_RECONCILED_PRIOR_DAYS + 2)
    expect(await restOfDay(daysAgo(9))).toBe(6)
  })

  it('a quarantine written since the last run brings in every day its session touched', async () => {
    await fullPassDoneToday()
    await successfulRun('10 minutes')
    await bill(daysAgo(15), '10.00', '1 hour')
    await bill(daysAgo(14), '10.00', '1 hour')
    await t.client`INSERT INTO session_quarantine
        (conversation_id, instance_id, teammate_id, region_id, org_unit_id,
         session_ts_start, session_ts_end, instance_ts_start, cost_usd, tokens, reason)
      VALUES ('sess-urw-q', ${instanceId}::uuid, ${teammateId}::uuid, ${regionId}::uuid, ${orgUnitId}::uuid,
              ${daysAgo(15) + 'T22:00:00Z'}::timestamptz, ${daysAgo(14) + 'T02:00:00Z'}::timestamptz,
              ${daysAgo(15) + 'T22:00:00Z'}::timestamptz, 1, 1, 'api-uncorroborated')`
    const res = await runUsageReconciliation(t.db)
    expect(res.mode).toBe('changed')
    expect(res.daysReconciled).toBe(ALWAYS_RECONCILED_PRIOR_DAYS + 3)
    expect(await restOfDay(daysAgo(15))).toBe(10)
    expect(await restOfDay(daysAgo(14))).toBe(10)
  })

  it('a second run with nothing new writes nothing', async () => {
    await bill(daysAgo(1), '9.00')
    await runUsageReconciliation(t.db)
    await successfulRun('1 second')
    const versions = async () =>
      (
        await t.client<{ v: string }[]>`
          SELECT ctid::text || ':' || xmin::text AS v FROM unaccounted_usage ORDER BY 1`
      ).map((r) => r.v)
    const before = await versions()
    expect(before).toHaveLength(1)
    const res = await runUsageReconciliation(t.db)
    expect(res.mode).toBe('changed')
    expect(res.unaccounted.rowsUpserted).toBe(0)
    expect(await versions()).toEqual(before)
  })
})
