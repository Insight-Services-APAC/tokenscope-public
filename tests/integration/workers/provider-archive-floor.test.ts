// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { runUsageRollup } from '../../../server/workers/usage-rollup'
import { runArchiveProviderLane } from '../../../server/workers/archive-provider-lane'

let t: TestDb
let regionId = ''
let unitId = ''
let personId = ''

const BELOW = '2025-07-10'
const FLOOR = '2025-09-01'
const ABOVE = '2025-10-10'

async function rollupRow(day: string, usd: number): Promise<void> {
  await t.client`
    INSERT INTO usage_rollup_daily
      (day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, usage_provenance,
       cost_usd, tokens, record_count)
    VALUES (${day}::date, ${personId}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid,
            'claude-code', 'claude-sonnet-4-6', 'provider-usage', ${usd}, 1000, 1)`
}

async function rollupDays(): Promise<string[]> {
  const rows = await t.client<{ day: string }[]>`
    SELECT day::text AS day FROM usage_rollup_daily WHERE teammate_id = ${personId}::uuid ORDER BY 1`
  return rows.map((r) => r.day)
}

async function partitionCount(): Promise<number> {
  const [row] = await t.client<{ n: number }[]>`
    SELECT count(*)::int AS n FROM pg_inherits WHERE inhparent = 'provider_usage_fact'::regclass`
  return row!.n
}

beforeAll(async () => {
  t = await startTestDb()
  ;[{ id: regionId }] = await t.client<{ id: string }[]>`
    INSERT INTO region (code, display_name) VALUES ('af', 'Archive floor') RETURNING id::text AS id`
  ;[{ id: unitId }] = await t.client<{ id: string }[]>`
    INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'af'::ltree, 'af-unit', 'Unit', 'bu', true) RETURNING id::text AS id`
  ;[{ id: personId }] = await t.client<{ id: string }[]>`
    INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id)
    VALUES ('oid-af', 'af@af.test', 'AF', ${regionId}::uuid, ${unitId}::uuid) RETURNING id::text AS id`
  await t.client`
    INSERT INTO kv_store (mount, key, value) VALUES ('usage-rollup', 'backfill-complete', now()::text)
    ON CONFLICT (mount, key) DO NOTHING`
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('the provider archive floor', () => {
  it('starts empty: nothing archived, nothing clamped', async () => {
    const [row] = await t.client<{ at: string | null }[]>`
      SELECT archived_through::text AS at FROM provider_usage_archive_state WHERE id = 'singleton'`
    expect(row!.at).toBeNull()
  })

  it("a person's full-history refresh after the floor moved keeps their rollup rows before it", async () => {
    await rollupRow(BELOW, 5)
    await rollupRow(ABOVE, 7)
    await t.client`UPDATE provider_usage_archive_state SET archived_through = ${FLOOR}::date WHERE id = 'singleton'`
    await t.client`INSERT INTO usage_rollup_refresh (teammate_id) VALUES (${personId}::uuid)
      ON CONFLICT (teammate_id) DO UPDATE SET requested_at = now()`

    const r = await runUsageRollup(t.db)
    expect(r.refreshedTeammates).toBe(1)
    expect(await rollupDays()).toEqual([BELOW])
  })

  it('without a floor the same refresh rebuilds the whole history (the clamp is the floor, nothing else)', async () => {
    await t.client`UPDATE provider_usage_archive_state SET archived_through = NULL WHERE id = 'singleton'`
    await rollupRow(ABOVE, 7)
    await t.client`INSERT INTO usage_rollup_refresh (teammate_id) VALUES (${personId}::uuid)
      ON CONFLICT (teammate_id) DO UPDATE SET requested_at = now()`
    await runUsageRollup(t.db)
    expect(await rollupDays()).toEqual([])
  })
})

describe('archive-provider-lane', () => {
  it('switched off, it retires nothing', async () => {
    const before = await partitionCount()
    const r = await runArchiveProviderLane(t.db, { enabled: false })
    expect(r).toMatchObject({ enabled: false, refused: 'disabled', archived: [], retentionMonths: 13 })
    expect(await partitionCount()).toBe(before)
  })

  it('is off unless the environment switches it on, and then still records readiness per month', async () => {
    const before = await partitionCount()
    const r = await runArchiveProviderLane(t.db)
    expect(r.enabled).toBe(false)
    expect(r.refused).toBe('disabled')
    expect(r.archived).toEqual([])
    expect(r.archivedThrough).toBeNull()
    expect(r.verdicts.length).toBeGreaterThan(0)
    const months = r.verdicts.map((v) => v.month)
    const [rec] = await t.client<{ n: number }[]>`
      SELECT count(*)::int AS n FROM provider_lane_month_check WHERE month = ANY(${months}::text[]::date[])`
    expect(rec!.n).toBe(r.verdicts.length)
    const now = new Date()
    const cutoff = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 13, 1)
    const expected: string[] = []
    for (let m = Date.UTC(2025, 5, 1); m < cutoff; ) {
      expected.push(new Date(m).toISOString().slice(0, 10))
      const d = new Date(m)
      m = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)
    }
    expect(r.eligible).toEqual(expected)
    expect(r.eligible.length).toBeGreaterThan(0)
    expect(await partitionCount()).toBe(before)
    const [floor] = await t.client<{ at: string | null }[]>`
      SELECT archived_through::text AS at FROM provider_usage_archive_state WHERE id = 'singleton'`
    expect(floor!.at).toBeNull()
  })

  it('refuses a retention under a year', async () => {
    const r = await runArchiveProviderLane(t.db, { enabled: true, retentionMonths: 6 })
    expect(r.refused).toBe('retention-too-short')
  })
})
