// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { wholeCompanyFinance, clampedFinance, clampedUsage } from '../../../server/reporting/engine/scope'
import { fetchTierExposure } from '../../../server/reporting/engine/tier-exposure'
import { fetchDailyMetrics } from '../../../server/reporting/engine/usage-series'
import { fetchAcrossActiveTrend } from '../../../server/reporting/across-regions'
import type { TierExposure, TierBand } from '../../../shared/reports/tier-exposure'
import { resolveServerClock } from '../../../shared/reports/clock'

const CLOCK = resolveServerClock(new Date('2026-12-31T12:00:00Z'))


let t: TestDb
let regionA = ''
let regionB = ''
let unitA = ''
let unitB = ''
let alice = ''
let bob = ''

const WINDOW = { startIso: '2026-06-01T00:00:00.000Z', endIso: '2026-06-05T00:00:00.000Z' }

const MINI_USD = 137.5

async function fact(over: {
  provider?: string
  model?: string | null
  contextWindow?: string | null
  date?: string
  costUsd?: number | null
  input?: number | null
  output?: number | null
  requests?: number | null
  teammate?: string
  region?: string
  unit?: string
}): Promise<void> {
  const isCost = over.costUsd != null
  await t.client`
    INSERT INTO provider_usage_fact
      (source, provider, teammate_id, date, tool, model, cost_type, context_window, cost_usd,
       input_tokens, output_tokens, requests, region_id, org_unit_id, cost_owning_unit_id)
    VALUES (
      'test-source',
      ${over.provider ?? 'anthropic'},
      ${over.teammate ?? alice}::uuid,
      ${over.date ?? '2026-06-02'}::date,
      'claude-code',
      ${over.model === undefined ? 'claude-opus-5' : over.model},
      ${isCost ? 'tokens' : null},
      ${over.contextWindow ?? null},
      ${isCost ? over.costUsd : null},
      ${isCost ? null : (over.input ?? null)},
      ${isCost ? null : (over.output ?? null)},
      ${isCost ? null : (over.requests ?? null)},
      ${over.region ?? regionA}::uuid,
      ${over.unit ?? unitA}::uuid,
      ${over.unit ?? unitA}::uuid)`
}

const arm = (e: TierExposure, provider: string) => e.providers.find((p) => p.provider === provider)!
const band = (e: TierExposure, provider: string, id: TierBand) =>
  arm(e, provider).bands.find((b) => b.band === id)!

beforeAll(async () => {
  t = await startTestDb()

  await t.client`INSERT INTO region (code, display_name) VALUES ('tea', 'Tier A'), ('teb', 'Tier B')`
  ;[{ id: regionA }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='tea'`
  ;[{ id: regionB }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='teb'`

  const mkUnit = async (region: string, code: string) => {
    await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${region}::uuid, ${code}::ltree, ${code}, ${code}, 'practice', true)`
    const [u] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code=${code}`
    return u!.id
  }
  unitA = await mkUnit(regionA, 'tua')
  unitB = await mkUnit(regionB, 'tub')

  const mkTeammate = async (region: string, unit: string, email: string) => {
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      VALUES (${'oid-' + email}, ${email}, ${email}, ${region}::uuid, ${unit}::uuid, true)`
    const [m] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${email}`
    return m!.id
  }
  alice = await mkTeammate(regionA, unitA, 'tier-alice@x.test')
  bob = await mkTeammate(regionB, unitB, 'tier-bob@x.test')

  await fact({ model: 'gpt-5-mini', contextWindow: '0-200k', costUsd: MINI_USD })
  await fact({ model: 'gpt-5-mini', contextWindow: '0-200k', input: 800, output: 200 })

  await fact({ model: 'claude-opus-5', contextWindow: '200k+', costUsd: 60 })
  await fact({ model: 'claude-opus-5', input: 300, output: 100 })

  await fact({ model: 'gemini-3-ultra', costUsd: 25 })

  await fact({ model: null, costUsd: 10 })

  await fact({ model: 'claude-sonnet-5', costUsd: 500, teammate: bob, region: regionB, unit: unitB })

  const mkInstance = async (tm: string, region: string, unit: string, tool: string) => {
    await t.client`INSERT INTO instance_attestation
        (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
      VALUES (gen_random_uuid(), ${'p-' + tm + tool}, ${tm}::uuid, ${tool}, ${region}::uuid, ${unit}::uuid, 'h', 'P')`
    const [i] = await t.client<{ id: string }[]>`
      SELECT instance_id::text AS id FROM instance_attestation
      WHERE teammate_id=${tm}::uuid AND tool=${tool} LIMIT 1`
    return i!.id
  }
  const ar = async (tm: string, region: string, unit: string, tool: string, usd: number) => {
    const inst = await mkInstance(tm, region, unit, tool)
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, tool, model, token_type, tokens, cost_usd,
         fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES (${inst}::uuid, ${tm}::uuid, ${region}::uuid, ${unit}::uuid, ${tool},
              'claude-sonnet-5', 'input', 1000, ${usd}, 'tier-1', 'estimated',
              '2026-06-02T00:00:00Z'::timestamptz, ${'conv-' + tm + tool})`
  }
  await ar(alice, regionA, unitA, 'claude-code', 12)
  await ar(alice, regionA, unitA, 'copilot-cli', 4)
  await ar(bob, regionB, unitB, 'claude-code', 9)
  await buildUsageRollup(t.db)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('fetchTierExposure — no fan-out against the REAL model_catalog seed', () => {
  it('counts a gpt-5-mini dollar exactly once, in economy', async () => {
    const e = await fetchTierExposure(t.db, wholeCompanyFinance, WINDOW)

    const [{ n }] = await t.client<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM model_catalog
      WHERE is_active AND position(model_pattern IN 'gpt-5-mini') > 0`
    expect(n).toBe(2)

    expect(band(e, 'anthropic', 'economy').spendUsd).toBeCloseTo(MINI_USD, 6)
    expect(band(e, 'anthropic', 'frontier').spendUsd).toBeCloseTo(60, 6)
    expect(band(e, 'anthropic', 'frontier').spendUsd).not.toBeCloseTo(60 + MINI_USD, 2)
  })

  it('bands sum to the lane total, and the lane total is the money inserted', async () => {
    const e = await fetchTierExposure(t.db, wholeCompanyFinance, WINDOW)
    const a = arm(e, 'anthropic')
    const inserted = MINI_USD + 60 + 25 + 10 + 500
    expect(a.bandedSpendUsd).toBeCloseTo(inserted, 6)
    expect(a.bands.reduce((s, b) => s + b.spendUsd, 0)).toBeCloseTo(inserted, 6)
  })

  it('shows an unseeded model as Unclassified, never folded into Economy', async () => {
    const e = await fetchTierExposure(t.db, wholeCompanyFinance, WINDOW)
    expect(band(e, 'anthropic', 'unclassified').spendUsd).toBeCloseTo(25, 6)
    expect(band(e, 'anthropic', 'no-model').spendUsd).toBeCloseTo(10, 6)
    expect(band(e, 'anthropic', 'economy').spendUsd).toBeCloseTo(MINI_USD, 6)
  })

  it('threads the scope clamp — region B’s $500 is excluded from region A', async () => {
    const e = await fetchTierExposure(
      t.db,
      clampedFinance(sql`region_id = ${regionA}::uuid`),
      WINDOW,
    )
    expect(arm(e, 'anthropic').bandedSpendUsd).toBeCloseTo(MINI_USD + 60 + 25 + 10, 6)
    expect(band(e, 'anthropic', 'mid').spendUsd).toBe(0)
  })
})

describe('fetchTierExposure — the context-window exposure reads the column (W0a D6, T6)', () => {
  it('bands the fact column and types the un-banded remainder', async () => {
    const e = await fetchTierExposure(t.db, wholeCompanyFinance, WINDOW)
    const ctx = arm(e, 'anthropic').contextWindow!

    expect(ctx.bands.map((b) => b.band)).toEqual(['0-200k', '200k+'])
    expect(ctx.bands[0]!.spendUsd).toBeCloseTo(MINI_USD, 6)
    expect(ctx.bands[1]!.spendUsd).toBeCloseTo(60, 6)
    expect(ctx.bands[0]!.tokens).toBe(1000)
    expect(ctx.bands[1]!.tokens).toBeNull()

    expect(ctx.unbandedSpendUsd).toBeCloseTo(25 + 10 + 500, 6)
    expect(ctx.unbandedReason).toBe('before-collection')

    expect(ctx.bandedSpendUsd + ctx.unbandedSpendUsd).toBeCloseTo(
      arm(e, 'anthropic').bandedSpendUsd,
      6,
    )

    expect(arm(e, 'github').contextWindow).toBeNull()
  })

  it('threads the scope clamp — region B stays out of region A’s remainder', async () => {
    const e = await fetchTierExposure(
      t.db,
      clampedFinance(sql`region_id = ${regionA}::uuid`),
      WINDOW,
    )
    const ctx = arm(e, 'anthropic').contextWindow!
    expect(ctx.unbandedSpendUsd).toBeCloseTo(25 + 10, 6)
    expect(ctx.bandedSpendUsd).toBeCloseTo(MINI_USD + 60, 6)
  })
})

describe('fetchTierExposure — measure exclusivity holds through one GROUP BY', () => {
  it('does not multiply cost by the token rows loaded beside it', async () => {
    const e = await fetchTierExposure(t.db, wholeCompanyFinance, WINDOW)
    expect(band(e, 'anthropic', 'economy').spendUsd).toBeCloseTo(MINI_USD, 6)
    expect(band(e, 'anthropic', 'economy').consumption).toBe(1000)
    expect(band(e, 'anthropic', 'frontier').consumption).toBe(400)
  })

  it('reports a band with money and no token row as NOT COUNTED, not zero', async () => {
    const e = await fetchTierExposure(t.db, wholeCompanyFinance, WINDOW)
    expect(band(e, 'anthropic', 'unclassified').consumption).toBeNull()
    expect(band(e, 'anthropic', 'no-model').consumption).toBeNull()
    expect(arm(e, 'anthropic').totalConsumption).toBe(1400)
    expect(arm(e, 'anthropic').consumptionCoveredSpendUsd).toBeCloseTo(MINI_USD + 60, 6)
  })
})

describe('fetchTierExposure — `no-data-yet` is not a zero', () => {
  it('reports github as no-data-yet while its adapter has written nothing', async () => {
    const e = await fetchTierExposure(t.db, wholeCompanyFinance, WINDOW)
    expect(arm(e, 'github').availability).toBe('no-data-yet')
    expect(arm(e, 'anthropic').availability).toBe('ok')
  })

  it('a scope with no rows in the window is a GENUINE zero, still `ok`', async () => {
    const e = await fetchTierExposure(t.db, wholeCompanyFinance, {
      startIso: '2025-01-01T00:00:00.000Z',
      endIso: '2025-01-05T00:00:00.000Z',
    })
    expect(arm(e, 'anthropic').availability).toBe('ok')
    expect(arm(e, 'anthropic').bandedSpendUsd).toBe(0)
  })

  it('flips to `ok` — and never bands the money — once a github row lands', async () => {
    await fact({ provider: 'github', model: null, costUsd: 90, date: '2026-06-03' })
    await fact({ provider: 'github', model: 'gpt-5-mini', requests: 40, date: '2026-06-03' })
    await fact({ provider: 'github', model: 'gpt-4o', requests: 10, date: '2026-06-03' })
    try {
      const e = await fetchTierExposure(t.db, wholeCompanyFinance, WINDOW)
      const g = arm(e, 'github')
      expect(g.availability).toBe('ok')
      expect(g.kind).toBe('mix-only')
      expect(g.bandedSpendUsd).toBe(0)
      expect(g.bands.every((b) => b.spendUsd === 0)).toBe(true)
      expect(g.unbandedSpendUsd).toBeCloseTo(90, 6)
      expect(band(e, 'github', 'economy').consumptionSharePct).toBeCloseTo(0.8, 9)
      expect(band(e, 'github', 'mid').consumptionSharePct).toBeCloseTo(0.2, 9)
    } finally {
      await t.client`DELETE FROM provider_usage_fact WHERE provider = 'github'`
    }
  })
})

describe('distinct daily actives vs the per-tool counts', () => {
  it('distinct ≤ Σ per-tool, and STRICTLY less on a day someone uses both', async () => {
    const daily = await fetchDailyMetrics(t.db, clampedUsage(sql`TRUE`), WINDOW, CLOCK)
    const perTool = await fetchAcrossActiveTrend(t.db, WINDOW)

    const byDay = new Map(perTool.map((p) => [p.day, p.claudeCode + p.copilot]))
    for (const d of daily) {
      const sum = byDay.get(d.day) ?? 0
      expect(d.activeUsers, `${d.day}: distinct must not exceed Σ per-tool`).toBeLessThanOrEqual(sum)
    }

    const both = daily.find((d) => d.day === '2026-06-02')!
    expect(both.activeUsers).toBe(2)
    expect(byDay.get('2026-06-02')).toBe(3)
    expect(both.activeUsers).toBeLessThan(byDay.get('2026-06-02')!)
  })
})
