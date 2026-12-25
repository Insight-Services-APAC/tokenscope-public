import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { sql } from 'drizzle-orm'
import {
  drainUnitDirty,
  markPlacementMoves,
  unitM365ByUnit,
  unitUsageByUnit,
  unitUsageFloor,
  unitUsageTotal,
} from '../../../server/usage/usage-unit-daily'
import { personNoProjectUnpriced, unitsWithUnpricedRateCardSql } from '../../../server/usage/spend/unpriced'
import { runUsageRollup } from '../../../server/workers/usage-rollup'
import { fetchUsageFreshness, USAGE_LATE_AFTER_MS } from '../../../server/usage/usage-freshness'

let t: TestDb
let regionId = ''
let unitA = ''
let unitB = ''
let mover = ''

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url

  await t.client`INSERT INTO region (code, display_name) VALUES ('uu', 'Unit Region')`
  ;[{ id: regionId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='uu'`
  for (const code of ['a', 'b']) {
    await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${regionId}::uuid, ${code}::ltree, ${code}, ${code.toUpperCase()}, 'bu', true)`
  }
  ;[{ id: unitA }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='a'`
  ;[{ id: unitB }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='b'`

  const people = [
    { email: 'a1@u.test', unit: unitA, usd: 10 },
    { email: 'a2@u.test', unit: unitA, usd: 20 },
    { email: 'a3@u.test', unit: unitA, usd: 30 },
    { email: 'b1@u.test', unit: unitB, usd: 40 },
    { email: 'b2@u.test', unit: unitB, usd: 50 },
  ]
  for (const p of people) {
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      VALUES (${'oid-' + p.email}, ${p.email}, ${p.email}, ${regionId}::uuid, ${p.unit}::uuid, true)`
    const [{ id }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${p.email}`
    if (p.email === 'a1@u.test') mover = id
    await t.client`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
      VALUES (gen_random_uuid(), 'u', ${id}::uuid, 'claude-code', ${regionId}::uuid, ${p.unit}::uuid, 'h', 'P')`
    const [{ inst }] = await t.client<{ inst: string }[]>`SELECT instance_id::text AS inst FROM instance_attestation WHERE teammate_id=${id}::uuid`
    for (const day of ['2026-07-02', '2026-07-03']) {
      await t.client`INSERT INTO attribution_record
          (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
        VALUES (${inst}::uuid, ${id}::uuid, ${regionId}::uuid, ${p.unit}::uuid, ${p.unit}::uuid, NULL::uuid, 'claude-code', 'claude-sonnet-4-6', 'input', 1000, ${p.usd},
                'tier-1', 'estimated', ${day + 'T00:00:00Z'}::timestamptz, ${'conv-' + id + day})`
      await t.client`INSERT INTO actual_spend
          (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt, region_id, org_unit_id, cost_owning_unit_id, dimension_source)
        VALUES (${id}::uuid, ${day}::date, 'claude-ai', 100, 100, ${p.usd / 10}, 'anthropic-analytics-api', false,
                ${regionId}::uuid, ${p.unit}::uuid, ${p.unit}::uuid, 'ingest-snapshot')`
    }
  }
  await buildUsageRollup(t.db)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

async function bothSides(from = '2026-07-01', to = '2026-08-01') {
  const agg = await t.client<{ unit: string | null; usd: string }[]>`
    SELECT cost_owning_unit_id::text AS unit, SUM(cost_usd)::text AS usd FROM usage_unit_daily
     WHERE day >= ${from}::date AND day < ${to}::date GROUP BY 1 ORDER BY 1`
  const view = await t.client<{ unit: string | null; usd: string }[]>`
    SELECT cost_owning_unit_id::text AS unit, SUM(cost_usd)::text AS usd FROM v_usage_rollup_current
     WHERE day >= ${from}::date AND day < ${to}::date GROUP BY 1 ORDER BY 1`
  const asMap = (rows: { unit: string | null; usd: string }[]) => new Map(rows.map((r) => [r.unit, Number(r.usd)]))
  return { agg: asMap(agg), view: asMap(view) }
}

async function readerVsView(from = '2026-07-01', to = '2026-08-01') {
  const units = sql`ARRAY[${unitA}::uuid, ${unitB}::uuid]`
  const read = await t.db.execute<{ unit_id: string; usd: string; as_of: string | null }>(unitUsageByUnit(units, { from, to }))
  const view = await t.client<{ unit: string; usd: string; as_of: string | null }[]>`
    SELECT cost_owning_unit_id::text AS unit, SUM(cost_usd)::text AS usd, to_char(MAX(day), 'YYYY-MM-DD') AS as_of
      FROM v_usage_rollup_current
     WHERE cost_owning_unit_id IN (${unitA}::uuid, ${unitB}::uuid) AND day >= ${from}::date AND day < ${to}::date
     GROUP BY 1`
  const asMap = (rows: Iterable<{ usd: string; as_of: string | null }>, key: (r: never) => string) =>
    new Map([...rows].map((r) => [key(r as never), { usd: Number(r.usd), asOf: r.as_of }]))
  return {
    read: asMap(read, (r: { unit_id: string }) => r.unit_id),
    view: asMap(view, (r: { unit: string }) => r.unit),
  }
}

describe('usage_unit_daily', () => {
  it('foots to the current-lens rollup, unit by unit, with money in both units', async () => {
    const { agg, view } = await bothSides()
    expect(agg).toEqual(view)
    expect(agg.get(unitA)).toBeGreaterThan(0)
    expect(agg.get(unitB)).toBeGreaterThan(0)
    const perBasis = (rel: string) =>
      t.client.unsafe<{ unit: string | null; basis: string; usd: string }[]>(
        `SELECT cost_owning_unit_id::text AS unit, basis, SUM(cost_usd)::numeric(20, 6)::text AS usd
           FROM ${rel} WHERE day >= '2026-07-01' AND day < '2026-08-01' GROUP BY 1, 2 ORDER BY 1, 2`,
      )
    const aggBasis = [...(await perBasis('usage_unit_daily'))]
    expect(aggBasis).toEqual([...(await perBasis('v_usage_rollup_current'))])
    expect(new Set(aggBasis.map((r) => r.basis))).toEqual(new Set(['none']))
  })

  it('a run with nothing new sums nothing', async () => {
    const res = await runUsageRollup(t.db)
    expect(res.unitPlacementMoves).toBe(0)
    expect(res.unitSlicesSummed).toBe(0)
  })

  it('a write to the rollup marks its slice; the next drain makes it foot again', async () => {
    await t.client`UPDATE usage_rollup_daily SET cost_usd = cost_usd + 7
      WHERE teammate_id = ${mover}::uuid AND day = '2026-07-02'::date AND tool = 'claude-code'`
    const marks = await t.client<{ day: string; tool: string }[]>`SELECT day::text AS day, tool FROM usage_unit_dirty`
    expect(marks).toEqual([{ day: '2026-07-02', tool: 'claude-code' }])
    const before = await bothSides()
    expect(before.agg).not.toEqual(before.view)

    const res = await drainUnitDirty(t.db)
    expect(res).toEqual({ slices: 1, remaining: false })
    const after = await bothSides()
    expect(after.agg).toEqual(after.view)
  })

  it('a person who moves Business Unit takes their provider history with them at the next run', async () => {
    const [{ usd: providerUsd }] = await t.client<{ usd: string }[]>`
      SELECT SUM(cost_usd)::text AS usd FROM usage_rollup_daily
       WHERE teammate_id = ${mover}::uuid AND usage_provenance = 'provider-usage'`
    expect(Number(providerUsd)).toBeGreaterThan(0)
    const before = await bothSides()

    await t.client`UPDATE teammate SET org_unit_id = ${unitB}::uuid WHERE id = ${mover}::uuid`
    const stale = await bothSides()
    expect(stale.agg).not.toEqual(stale.view)
    const now = await readerVsView()
    expect(now.read).toEqual(now.view)
    expect(now.read.get(unitB)!.usd - before.agg.get(unitB)!).toBeCloseTo(Number(providerUsd), 6)
    const [{ floor_month }] = [
      ...(await t.db.execute<{ floor_month: string | null }>(unitUsageFloor(sql`ARRAY[${unitB}::uuid]`))),
    ]
    expect(floor_month).toBe('2026-07')

    expect(await markPlacementMoves(t.db)).toBe(1)
    await drainUnitDirty(t.db)
    const after = await bothSides()
    expect(after.agg).toEqual(after.view)
    const settled = await readerVsView()
    expect(settled.read).toEqual(settled.view)
    expect(after.agg.get(unitB)! - before.agg.get(unitB)!).toBeCloseTo(Number(providerUsd), 6)
    expect(before.agg.get(unitA)! - after.agg.get(unitA)!).toBeCloseTo(Number(providerUsd), 6)

    expect(await markPlacementMoves(t.db)).toBe(0)
  })

  it('usage with no price is named under the unit that holds the money, before, during and after a move is summed', async () => {
    const [{ id }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email = 'a2@u.test'`
    const named = async () =>
      [...(await t.db.execute<{ unit_id: string }>(unitsWithUnpricedRateCardSql(sql`ARRAY[${unitA}::uuid, ${unitB}::uuid]`, { from: '2026-07-01', to: '2026-08-01' })))]
        .map((r) => r.unit_id).sort()
    const place = (unit: string) => t.client`UPDATE teammate SET org_unit_id = ${unit}::uuid WHERE id = ${id}::uuid`
    await t.client`UPDATE usage_rollup_daily SET tool = 'codex', unpriced_tokens = 5
      WHERE teammate_id = ${id}::uuid AND day = '2026-07-02'::date AND tool = 'claude-ai'`
    await drainUnitDirty(t.db)
    expect(await named()).toEqual([unitA])
    const onNoProject = (settledThrough: string) =>
      personNoProjectUnpriced(t.db as never, id, { startIso: '2026-07-01T00:00:00.000Z', endIso: '2026-07-20T00:00:00.000Z' }, { settledThrough })
    expect(await onNoProject('2026-07-10')).toBe(true)
    expect(await onNoProject('2026-07-01')).toBe(false)
    await place(unitB)
    expect(await named()).toEqual([unitB])
    await markPlacementMoves(t.db)
    expect(await named()).toEqual([unitA, unitB].sort())
    await drainUnitDirty(t.db)
    expect(await named()).toEqual([unitB])

    await place(unitA)
    await t.client`UPDATE usage_rollup_daily SET tool = 'claude-ai', unpriced_tokens = 0
      WHERE teammate_id = ${id}::uuid AND day = '2026-07-02'::date AND tool = 'codex'`
    await markPlacementMoves(t.db)
    await drainUnitDirty(t.db)
  })

  it('a slice rebuilt to empty leaves no sum behind', async () => {
    await t.client`DELETE FROM usage_rollup_daily WHERE day = '2026-07-03'::date AND tool = 'claude-ai'`
    await drainUnitDirty(t.db)
    const [{ n }] = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM usage_unit_daily WHERE day = '2026-07-03'::date AND tool = 'claude-ai'`
    expect(Number(n)).toBe(0)
    const after = await bothSides()
    expect(after.agg).toEqual(after.view)
  })
})

describe('usage_unit_daily: a move on a day still waiting to be summed', () => {
  it('shows what the last run counted, never a figure matching neither placement', async () => {
    const counted = await readerVsView()
    expect(counted.read).toEqual(counted.view)
    await t.client`UPDATE usage_rollup_daily SET cost_usd = cost_usd + 5
      WHERE teammate_id = ${mover}::uuid AND usage_provenance = 'provider-usage'`
    await t.client`UPDATE teammate SET org_unit_id = ${unitA}::uuid WHERE id = ${mover}::uuid`
    const waiting = await readerVsView()
    expect(waiting.read).toEqual(counted.read)
    for (const v of waiting.read.values()) expect(v.usd).toBeGreaterThanOrEqual(0)

    expect(await markPlacementMoves(t.db)).toBe(1)
    await drainUnitDirty(t.db)
    const settled = await readerVsView()
    expect(settled.read).toEqual(settled.view)
  })
})

async function bothRegions() {
  const agg = await t.client<{ region: string | null; usd: string }[]>`
    SELECT region_id::text AS region, SUM(cost_usd)::text AS usd FROM usage_unit_daily GROUP BY 1 ORDER BY 1`
  const view = await t.client<{ region: string | null; usd: string }[]>`
    SELECT region_id::text AS region, SUM(cost_usd)::text AS usd FROM v_usage_rollup_current GROUP BY 1 ORDER BY 1`
  const asMap = (rows: { region: string | null; usd: string }[]) => new Map(rows.map((r) => [r.region, Number(r.usd)]))
  return { agg: asMap(agg), view: asMap(view) }
}

describe('usage_unit_daily: regions, the per-run cap, and a writer still open', () => {
  it('a person who moves region takes ALL their rows to it (the current lens moves every row by region)', async () => {
    await t.client`INSERT INTO region (code, display_name) VALUES ('uv', 'Other Region')`
    const [{ id: other }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='uv'`
    await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${other}::uuid, 'c'::ltree, 'c', 'C', 'bu', true)`
    const [{ id: unitC }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='c'`
    const [{ usd }] = await t.client<{ usd: string }[]>`
      SELECT SUM(cost_usd)::text AS usd FROM usage_rollup_daily WHERE teammate_id = ${mover}::uuid`

    await t.client`UPDATE teammate SET org_unit_id = ${unitC}::uuid WHERE id = ${mover}::uuid`
    const floorC = async () =>
      [...(await t.db.execute<{ floor_month: string | null }>(unitUsageFloor(sql`ARRAY[${unitC}::uuid]`)))][0]!
        .floor_month
    expect(await floorC()).toBe('2026-07')
    const days = { from: '2026-07-01', to: '2026-08-01' }
    const regionNow = async (region: string) =>
      Number([...(await t.db.execute<{ usd: string }>(unitUsageTotal(region, days)))][0]!.usd)
    const viewRegion = async (region: string) =>
      Number((await t.client<{ usd: string }[]>`
        SELECT COALESCE(SUM(cost_usd), 0)::text AS usd FROM v_usage_rollup_current
         WHERE region_id = ${region}::uuid AND day >= '2026-07-01' AND day < '2026-08-01'`)[0]!.usd)
    expect(await regionNow(other)).toBeCloseTo(Number(usd), 6)
    expect(await regionNow(regionId)).toBeCloseTo(await viewRegion(regionId), 6)
    const all = Number([...(await t.db.execute<{ usd: string }>(unitUsageTotal(null, days)))][0]!.usd)
    const [{ usd: viewAll }] = await t.client<{ usd: string }[]>`
      SELECT SUM(cost_usd)::text AS usd FROM v_usage_rollup_current WHERE day >= '2026-07-01' AND day < '2026-08-01'`
    expect(all).toBeCloseTo(Number(viewAll), 6)

    expect(await markPlacementMoves(t.db)).toBe(1)
    expect(await floorC()).toBe('2026-07')
    await drainUnitDirty(t.db)
    expect(await floorC()).toBe('2026-07')

    const after = await bothRegions()
    expect(after.agg).toEqual(after.view)
    expect(after.agg.get(other)).toBeCloseTo(Number(usd), 6)
  })

  it('drains newest days first, at most the cap a run, and says what is left', async () => {
    await t.client`UPDATE usage_rollup_daily SET cost_usd = cost_usd + 1 WHERE teammate_id = ${mover}::uuid`
    const marks = await t.client<{ day: string; tool: string }[]>`SELECT day::text AS day, tool FROM usage_unit_dirty ORDER BY day DESC, tool`
    expect(marks.length).toBeGreaterThan(1)

    const first = await drainUnitDirty(t.db, { maxSlices: 1 })
    expect(first).toEqual({ slices: 1, remaining: true })
    const left = await t.client<{ day: string; tool: string }[]>`SELECT day::text AS day, tool FROM usage_unit_dirty`
    expect(left.map((r) => `${r.day} ${r.tool}`)).not.toContain(`${marks[0]!.day} ${marks[0]!.tool}`)
    expect(left).toHaveLength(marks.length - 1)

    expect(await drainUnitDirty(t.db, { deadline: Date.now() - 1 })).toEqual({ slices: 0, remaining: true })
    expect((await drainUnitDirty(t.db)).remaining).toBe(false)
    const after = await bothSides()
    expect(after.agg).toEqual(after.view)
  })

  it('a write still open when the drain runs is not summed early and keeps its mark', async () => {
    const day = '2026-07-02'
    const tool = 'claude-code'
    await t.client`INSERT INTO usage_unit_dirty (day, tool) VALUES (${day}::date, ${tool})`
    await drainUnitDirty(t.db)
    await t.client`INSERT INTO usage_unit_dirty (day, tool) VALUES (${day}::date, ${tool})`

    let during: { slices: number; remaining: boolean } | null = null
    await t.client.begin(async (w) => {
      await w`UPDATE usage_rollup_daily SET cost_usd = cost_usd + 100
               WHERE teammate_id = ${mover}::uuid AND day = ${day}::date AND tool = ${tool}`
      during = await drainUnitDirty(t.db)
    })
    expect(during).toEqual({ slices: 0, remaining: true })

    expect((await drainUnitDirty(t.db)).slices).toBe(1)
    const after = await bothSides()
    expect(after.agg).toEqual(after.view)
  })
})

describe('fetchUsageFreshness: what the "next update is late" line reads', () => {
  const at = (iso: string) => new Date(iso)
  async function run(finished: string, status = 'success') {
    await t.client`INSERT INTO worker_run (worker_name, started_at, finished_at, status)
      VALUES ('usage-rollup', ${finished}::timestamptz - interval '2 minutes', ${finished}::timestamptz, ${status})`
  }

  it('no finished run: nothing to be "up to", and late', async () => {
    await t.client`DELETE FROM worker_run WHERE worker_name = 'usage-rollup'`
    await t.client`DELETE FROM usage_unit_dirty`
    await t.client`DELETE FROM usage_rollup_refresh`
    await t.client`DELETE FROM usage_rollup_rebuild`
    expect(await fetchUsageFreshness(t.db, at('2026-11-18T02:00:00Z'))).toEqual({
      countedThrough: null,
      now: '2026-11-18T02:00:00.000Z',
      late: true,
    })
  })

  it('counted up to the last SUCCESSFUL run; late only past two runs and a run\'s length', async () => {
    await run('2026-11-18T01:24:00Z')
    await run('2026-11-18T01:39:00Z', 'failure')
    const f = await fetchUsageFreshness(t.db, at('2026-11-18T01:50:00Z'))
    expect(f).toMatchObject({ countedThrough: '2026-11-18T01:24:00.000Z', late: false })
    const edge = new Date(Date.parse('2026-11-18T01:24:00Z') + USAGE_LATE_AFTER_MS)
    expect((await fetchUsageFreshness(t.db, edge)).late).toBe(false)
    expect((await fetchUsageFreshness(t.db, new Date(edge.getTime() + 1000))).late).toBe(true)
  })

  it('a change still waiting to be summed holds the count back to when it FIRST went out of date', async () => {
    await t.client`INSERT INTO usage_unit_dirty (day, tool, marked_at, first_marked_at)
      VALUES ('2026-07-02', 'claude-ai', '2026-11-18T00:30:00Z', '2026-11-18T00:30:00Z')`
    const f = await fetchUsageFreshness(t.db, at('2026-11-18T01:50:00Z'))
    expect(f).toMatchObject({ countedThrough: '2026-11-18T00:30:00.000Z', late: true })
    await t.client`UPDATE usage_unit_dirty SET marked_at = '2026-11-18T01:45:00Z'`
    expect(await fetchUsageFreshness(t.db, at('2026-11-18T01:50:00Z'))).toMatchObject({
      countedThrough: '2026-11-18T00:30:00.000Z',
      late: true,
    })
    await t.client`DELETE FROM usage_unit_dirty`
  })

  it('a person\'s rollup rebuild still queued holds the count back too', async () => {
    await t.client`INSERT INTO usage_rollup_refresh (teammate_id, requested_at)
      VALUES (${mover}::uuid, '2026-11-18T00:40:00Z')`
    expect(await fetchUsageFreshness(t.db, at('2026-11-18T01:50:00Z'))).toMatchObject({
      countedThrough: '2026-11-18T00:40:00.000Z',
      late: true,
    })
    await t.client`DELETE FROM usage_rollup_refresh`
  })
})

describe('unitM365ByUnit: Microsoft completeness follows the dollars (issue 960)', () => {
  it('a person with unpriced credits who moved since the last run warns their new unit, not the old one', async () => {
    await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', true, false)
      ON CONFLICT (key) DO UPDATE SET m365_copilot = true`
    await t.client`INSERT INTO m365_tenant (tenant_id, display_name) VALUES ('9a1e0000-0000-4000-8000-0000000009f0', 'Fixture 960') ON CONFLICT DO NOTHING`
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      VALUES ('oid-m960', 'm960@u.test', 'm960', ${regionId}::uuid, ${unitA}::uuid, true)`
    const [{ id: person }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email = 'm960@u.test'`
    await t.client`
      INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, usage_provenance, basis, cost_usd, tokens, record_count, credits)
      VALUES ('2026-08-05'::date, ${person}::uuid, ${regionId}::uuid, ${unitA}::uuid, ${unitA}::uuid, NULL, 'm365-copilot', 'provider-usage', 'none', 0, 0, 1, 400)`
    await markPlacementMoves(t.db)
    await drainUnitDirty(t.db)
    const units = sql`ARRAY[${unitA}::uuid, ${unitB}::uuid]`
    const read = async () =>
      new Map(
        [...(await t.db.execute<{ unit_id: string; m365_credits: string; m365_unpriced_months: string[] | null }>(
          unitM365ByUnit(units, { from: '2026-08-01', to: '2026-09-01' }),
        ))].map((r) => [r.unit_id, { credits: Number(r.m365_credits), months: r.m365_unpriced_months }]),
      )
    try {
      expect((await read()).get(unitA)).toEqual({ credits: 400, months: ['2026-08'] })

      await t.client`UPDATE teammate SET org_unit_id = ${unitB}::uuid WHERE id = ${person}::uuid`
      const stale = await read()
      expect(stale.get(unitB)).toEqual({ credits: 400, months: ['2026-08'] })
      expect(stale.has(unitA)).toBe(false)
    } finally {
      await t.client`DELETE FROM usage_rollup_daily WHERE teammate_id = ${person}::uuid`
      await t.client`DELETE FROM usage_unit_placement WHERE teammate_id = ${person}::uuid`
      await t.client`DELETE FROM teammate WHERE id = ${person}::uuid`
      await drainUnitDirty(t.db)
      await t.client`DELETE FROM m365_tenant WHERE tenant_id = '9a1e0000-0000-4000-8000-0000000009f0'`
      await t.client`UPDATE preview_feature_setting SET m365_copilot = false WHERE key = 'policy'`
    }
  })
})
