// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup, rebuildUsageRollup } from '../helpers/usage-rollup'
import {
  wholeCompanyUsage,
  wholeCompanyFinance,
  clampedUsage,
  clampedFinance,
  scopeSql,
} from '../../../server/reporting/engine/scope'
import {
  fetchUsageWeeklyLanes,
  fetchDailyMetrics,
} from '../../../server/reporting/engine/usage-series'
import {
  fetchChargebackTrend,
  fetchChargebackLaneTrend,
  fetchChargebackLanes,
} from '../../../server/reporting/engine/chargeback-series'
import { fetchKpiCore } from '../../../server/reporting/engine/kpis'
import { fetchPerPerson } from '../../../server/reporting/engine/per-person'
import { fetchDrivers } from '../../../server/reporting/engine/drivers'
import { resolveServerClock } from '../../../shared/reports/clock'

const CLOCK = resolveServerClock(new Date('2026-12-31T12:00:00Z'))


let t: TestDb
let regionA = ''
let regionB = ''

const WINDOW = { startIso: '2026-06-01T00:00:00.000Z', endIso: '2026-06-04T00:00:00.000Z' }

beforeAll(async () => {
  t = await startTestDb()
  await t.client`INSERT INTO region (code, display_name) VALUES ('sa', 'Scope A'), ('sb', 'Scope B')`
  ;[{ id: regionA }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='sa'`
  ;[{ id: regionB }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='sb'`

  const seed = async (code: string, region: string, usd: number, usageUsd: number) => {
    await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${region}::uuid, ${code}::ltree, ${code}, ${code}, 'practice', true)`
    const [u] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code=${code}`
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id)
      VALUES (${'oid-' + code}, ${code + '@x.test'}, ${code}, ${region}::uuid, ${u!.id}::uuid)`
    const [m] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${code + '@x.test'}`
    await t.client`INSERT INTO actual_spend (teammate_id, date, tool, cost_usd, input_tokens, output_tokens, chargeback_exempt)
      VALUES (${m!.id}::uuid, DATE '2026-06-02', 'claude-code', ${usd}, 10, 5, false)`

    await t.client`INSERT INTO instance_attestation
        (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
      VALUES (gen_random_uuid(), ${'p-' + code}, ${m!.id}::uuid, 'claude-code', ${region}::uuid, ${u!.id}::uuid, 'h', 'P')`
    const [inst] = await t.client<{ id: string }[]>`
      SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${m!.id}::uuid LIMIT 1`
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, tool, model, token_type, tokens, cost_usd,
         fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES (${inst!.id}::uuid, ${m!.id}::uuid, ${region}::uuid, ${u!.id}::uuid, 'claude-code',
              'claude-sonnet-4-6', 'input', 1000, ${usageUsd}, 'tier-1', 'estimated',
              '2026-06-02T00:00:00Z'::timestamptz, ${'conv-' + code})`
  }
  await seed('sa', regionA, 100, 11)
  await seed('sb', regionB, 7, 3)

  const [ccA] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='sa'`
  const [ent] = await t.client<{ id: string }[]>`
    INSERT INTO provider_enterprise (provider, external_id, display_name)
    VALUES ('github', 'scope-ent', 'Scope Ent') RETURNING id::text AS id`
  const [po] = await t.client<{ id: string }[]>`
    INSERT INTO provider_org (provider, external_org_id, display_name, provider_enterprise_id, cost_owning_unit_id)
    VALUES ('github', 'scope-org', 'Scope Org', ${ent!.id}::uuid, ${ccA!.id}::uuid) RETURNING id::text AS id`
  await t.client`
    INSERT INTO copilot_pool_bill
      (month, provider_enterprise_id, provider_org_id, cost_owning_unit_id, seats,
       license_net_usd, overage_net_usd, unclassified_net_usd, included_allowance_usd, usage_gross_usd)
    VALUES (DATE '2026-06-01', ${ent!.id}::uuid, ${po!.id}::uuid, ${ccA!.id}::uuid, 5, 200, 100, 55, 400, 350)`
  await buildUsageRollup(t.db)
})

const MONTH_WINDOW = { startIso: '2026-06-01T00:00:00.000Z', endIso: '2026-07-01T00:00:00.000Z' }

afterAll(async () => {
  await stopTestDb(t)
})

const total = (rows: { chargeUsd: number }[]) => rows.reduce((a, r) => a + r.chargeUsd, 0)
const clampA = () => clampedFinance(sql`region_id = ${regionA}::uuid`)
const clampAUsage = () => clampedUsage(sql`region_id = ${regionA}::uuid`)

describe('the clamp is threaded, in both directions', () => {
  it('a clamped caller sees ONLY its own region', async () => {
    const rows = await fetchChargebackTrend(t.db, clampA(), WINDOW, CLOCK)
    expect(total(rows)).toBeCloseTo(100, 2)
    expect(total(rows)).not.toBeCloseTo(107, 2)
  })

  it('a whole-company caller sees EVERY region, not just one', async () => {
    const rows = await fetchChargebackTrend(t.db, wholeCompanyFinance, WINDOW, CLOCK)
    expect(total(rows)).toBeCloseTo(107, 2)
    expect(total(rows)).not.toBeCloseTo(100, 2)
  })

  it('the lane trend threads the clamp identically to the total', async () => {
    const clamped = await fetchChargebackLaneTrend(t.db, clampA(), WINDOW)
    const all = await fetchChargebackLaneTrend(t.db, wholeCompanyFinance, WINDOW)
    expect(total(clamped)).toBeCloseTo(100, 2)
    expect(total(all)).toBeCloseTo(107, 2)
  })

  it('Σ lanes equals the total for the SAME scope, cent-exactly', async () => {
    for (const scope of [clampA(), wholeCompanyFinance]) {
      const totals = await fetchChargebackTrend(t.db, scope, WINDOW, CLOCK)
      const lanes = await fetchChargebackLaneTrend(t.db, scope, WINDOW)
      expect(total(lanes)).toBeCloseTo(total(totals), 2)
    }
  })

  it('zero-fills the total series but not the lane series', async () => {
    const totals = await fetchChargebackTrend(t.db, wholeCompanyFinance, WINDOW, CLOCK)
    const lanes = await fetchChargebackLaneTrend(t.db, wholeCompanyFinance, WINDOW)
    expect(totals.length).toBe(3)
    expect(totals.filter((r) => r.chargeUsd === 0).length).toBe(2)
    expect(lanes.every((r) => r.chargeUsd !== 0)).toBe(true)
  })
})

describe('fetchChargebackLanes threads the same clamp', () => {
  const laneTotal = (rows: { chargeUsd: number }[]) => rows.reduce((a, r) => a + r.chargeUsd, 0)

  it('clamps to one region, and reports every region when unclamped', async () => {
    const mine = await fetchChargebackLanes(t.db, clampA(), WINDOW, { copilotChargeback: false })
    const all = await fetchChargebackLanes(t.db, wholeCompanyFinance, WINDOW, { copilotChargeback: false })
    expect(laneTotal(mine)).toBeCloseTo(100, 2)
    expect(laneTotal(all)).toBeCloseTo(107, 2)
  })

  it('agrees with the day-series total for the SAME scope', async () => {
    for (const scope of [clampA(), wholeCompanyFinance]) {
      const lanes = await fetchChargebackLanes(t.db, scope, WINDOW, { copilotChargeback: false })
      const days = await fetchChargebackTrend(t.db, scope, WINDOW, CLOCK)
      expect(laneTotal(lanes)).toBeCloseTo(laneTotal(days), 2)
    }
  })

  it('INCLUDES the pooled Copilot lanes over a month-aligned window', async () => {
    const on = await fetchChargebackLanes(t.db, wholeCompanyFinance, MONTH_WINDOW, {
      copilotChargeback: true,
    })
    const off = await fetchChargebackLanes(t.db, wholeCompanyFinance, MONTH_WINDOW, {
      copilotChargeback: false,
    })
    expect(laneTotal(on)).toBeGreaterThan(laneTotal(off))
    expect(on.some((r) => r.lane.startsWith('copilot'))).toBe(true)
  })

  it('keeps the month-grained Copilot pool OUT of a non-month-aligned window', async () => {
    const withPool = await fetchChargebackLanes(t.db, wholeCompanyFinance, WINDOW, {
      copilotChargeback: true,
    })
    const without = await fetchChargebackLanes(t.db, wholeCompanyFinance, WINDOW, {
      copilotChargeback: false,
    })
    expect(laneTotal(withPool)).toBeCloseTo(laneTotal(without), 2)
    expect(withPool.some((r) => r.lane.startsWith('copilot'))).toBe(false)
  })

  it('clamps the pooled lanes too, not just the daily bill', async () => {
    const b = await fetchChargebackLanes(
      t.db,
      clampedFinance(sql`region_id = ${regionB}::uuid`),
      MONTH_WINDOW,
      { copilotChargeback: true },
    )
    expect(b.some((r) => r.lane.startsWith('copilot'))).toBe(false)
  })
})

describe('tool folding — what reaches a lane, and what never vanishes', () => {
  const laneOf = (rows: { lane: string; chargeUsd: number }[], lane: string) =>
    rows.filter((r) => r.lane === lane).reduce((a, r) => a + r.chargeUsd, 0)

  it('folds an unknown tool into `other` rather than dropping it', async () => {
    const [m] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email='sa@x.test'`
    try {
      await t.client`INSERT INTO actual_spend (teammate_id, date, tool, cost_usd, input_tokens, output_tokens, chargeback_exempt)
        VALUES (${m!.id}::uuid, DATE '2026-06-03', 'some-future-tool', 4, 1, 1, false)`
      const lanes = await fetchChargebackLaneTrend(t.db, wholeCompanyFinance, WINDOW)
      const totals = await fetchChargebackTrend(t.db, wholeCompanyFinance, WINDOW, CLOCK)
      expect(laneOf(lanes, 'other')).toBeCloseTo(4, 2)
      expect(lanes.reduce((a, r) => a + r.chargeUsd, 0)).toBeCloseTo(
        totals.reduce((a, r) => a + r.chargeUsd, 0),
        2,
      )
    } finally {
      await t.client`DELETE FROM actual_spend WHERE date = DATE '2026-06-03'`
    }
  })

  it('MERGES two tools that share one lane into a single cell', async () => {
    const [m] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email='sa@x.test'`
    try {
      await t.client`INSERT INTO actual_spend (teammate_id, date, tool, cost_usd, input_tokens, output_tokens, chargeback_exempt)
        VALUES (${m!.id}::uuid, DATE '2026-06-03', 'unknown-a', 2, 1, 1, false)`
      await t.client`INSERT INTO actual_spend (teammate_id, date, tool, cost_usd, input_tokens, output_tokens, chargeback_exempt)
        VALUES (${m!.id}::uuid, DATE '2026-06-03', 'unknown-b', 3, 1, 1, false)`
      const lanes = await fetchChargebackLaneTrend(t.db, wholeCompanyFinance, WINDOW)
      const onThatDay = lanes.filter((r) => r.day === '2026-06-03' && r.lane === 'other')
      expect(onThatDay.length).toBe(1)
      expect(onThatDay[0]!.chargeUsd).toBeCloseTo(5, 2)
    } finally {
      await t.client`DELETE FROM actual_spend WHERE date = DATE '2026-06-03'`
    }
  })
})

describe('the §A usage engine threads the clamp on its own lane', () => {
  const usd = (rows: { usd: number }[]) => rows.reduce((a, r) => a + r.usd, 0)

  it('clamps §A usage to one region, and reports all regions when unclamped', async () => {
    const mine = await fetchUsageWeeklyLanes(t.db, clampAUsage(), MONTH_WINDOW)
    const all = await fetchUsageWeeklyLanes(t.db, wholeCompanyUsage, MONTH_WINDOW)
    expect(usd(mine)).toBeCloseTo(11, 2)
    expect(usd(all)).toBeCloseTo(14, 2)
  })

  it('clamps the daily metrics, and counts distinct people per scope', async () => {
    const mine = await fetchDailyMetrics(t.db, clampAUsage(), MONTH_WINDOW, CLOCK)
    const all = await fetchDailyMetrics(t.db, wholeCompanyUsage, MONTH_WINDOW, CLOCK)
    expect(mine.reduce((a, r) => a + r.genuineUsd, 0)).toBeCloseTo(11, 2)
    expect(all.reduce((a, r) => a + r.genuineUsd, 0)).toBeCloseTo(14, 2)
    expect(Math.max(...mine.map((r) => r.activeUsers))).toBe(1)
    expect(Math.max(...all.map((r) => r.activeUsers))).toBe(2)
  })

  it('counts a person ONCE per day however many times they emitted', async () => {
    const [m] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email='sa@x.test'`
    const [inst] = await t.client<{ id: string }[]>`
      SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${m!.id}::uuid LIMIT 1`
    const [u] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='sa'`
    try {
      await t.client`INSERT INTO attribution_record
          (instance_id, teammate_id, region_id, org_unit_id, tool, model, token_type, tokens, cost_usd,
           fidelity_tier, cost_basis, ts_event, claude_session_id)
        VALUES (${inst!.id}::uuid, ${m!.id}::uuid, ${regionA}::uuid, ${u!.id}::uuid, 'claude-code',
                'claude-sonnet-4-6', 'input', 500, 1, 'tier-1', 'estimated',
                '2026-06-02T12:00:00Z'::timestamptz, 'conv-sa-second')`
      await rebuildUsageRollup(t.db)
      const rows = await fetchDailyMetrics(t.db, clampAUsage(), MONTH_WINDOW, CLOCK)
      const day = rows.find((r) => r.day === '2026-06-02')!
      expect(day.activeUsers).toBe(1)
      expect(day.genuineUsd).toBeCloseTo(12, 2)
    } finally {
      await t.client`DELETE FROM attribution_record WHERE claude_session_id = 'conv-sa-second'`
      await rebuildUsageRollup(t.db)
    }
  })

  it('zero-fills every day of the window, so a sparkline keeps its shape', async () => {
    const rows = await fetchDailyMetrics(t.db, wholeCompanyUsage, MONTH_WINDOW, CLOCK)
    expect(rows.length).toBe(30)
    expect(rows.filter((r) => r.genuineUsd === 0).length).toBe(29)
  })

  it('reads the USAGE lane, not the bill lane', async () => {
    const usage = await fetchUsageWeeklyLanes(t.db, wholeCompanyUsage, MONTH_WINDOW)
    const bill = await fetchChargebackTrend(t.db, wholeCompanyFinance, MONTH_WINDOW, CLOCK)
    expect(usd(usage)).toBeCloseTo(14, 2)
    expect(bill.reduce((a, r) => a + r.chargeUsd, 0)).toBeCloseTo(107, 2)
    expect(usd(usage)).not.toBeCloseTo(107, 2)
  })
})

describe('the KPI row threads a SEPARATE clamp per lane', () => {
  const scopeA = () => ({
    usage: clampedUsage(sql`region_id = ${regionA}::uuid`),
    finance: clampedFinance(sql`region_id = ${regionA}::uuid`),
    monthFloorKey: `test:region:${regionA}`,
  })
  const scopeAll = () => ({
    usage: wholeCompanyUsage,
    finance: wholeCompanyFinance,
    monthFloorKey: 'test:across:global',
  })
  const OFF = { copilotChargeback: false, momMonthRange: null, now: new Date('2026-07-15T00:00:00Z') }

  it('clamps the §A half to one region, and reports every region unclamped', async () => {
    const mine = await fetchKpiCore(t.db, scopeA(), MONTH_WINDOW, OFF)
    const all = await fetchKpiCore(t.db, scopeAll(), MONTH_WINDOW, OFF)
    expect(mine.genuineUsd).toBeCloseTo(11, 2)
    expect(all.genuineUsd).toBeCloseTo(14, 2)
    expect(mine.activeUsers).toBe(1)
    expect(all.activeUsers).toBe(2)
  })

  it('clamps the §B half to one region, and reports every region unclamped', async () => {
    const mine = await fetchKpiCore(t.db, scopeA(), MONTH_WINDOW, OFF)
    const all = await fetchKpiCore(t.db, scopeAll(), MONTH_WINDOW, OFF)
    expect(mine.anthropicChargeableUsd).toBeCloseTo(100, 2)
    expect(all.anthropicChargeableUsd).toBeCloseTo(107, 2)
    expect(mine.billedTeammates).toBe(1)
    expect(all.billedTeammates).toBe(2)
  })

  it('keeps the two lanes apart — the §A total is never the §B one', async () => {
    const all = await fetchKpiCore(t.db, scopeAll(), MONTH_WINDOW, OFF)
    expect(all.genuineUsd).not.toBeCloseTo(all.anthropicChargeableUsd, 2)
    expect(all.avgChargePerBilledUser).toBeCloseTo(107 / 2, 2)
  })

  it('folds the pooled Copilot net only in chargeback mode, on the SAME clamp', async () => {
    const off = await fetchKpiCore(t.db, scopeAll(), MONTH_WINDOW, OFF)
    const on = await fetchKpiCore(t.db, scopeAll(), MONTH_WINDOW, { ...OFF, copilotChargeback: true })
    expect(off.copilotChargeableUsd).toBeGreaterThan(0)
    expect(off.chargeableUsd).toBeCloseTo(off.anthropicChargeableUsd, 2)
    expect(on.chargeableUsd).toBeCloseTo(on.anthropicChargeableUsd + on.copilotChargeableUsd, 2)
    expect(on.copilotPartialMonthUnavailable).toBe(false)

    const b = await fetchKpiCore(
      t.db,
      {
        usage: clampedUsage(sql`region_id = ${regionB}::uuid`),
        finance: clampedFinance(sql`region_id = ${regionB}::uuid`),
        monthFloorKey: `test:region:${regionB}`,
      },
      MONTH_WINDOW,
      { ...OFF, copilotChargeback: true },
    )
    expect(b.copilotChargeableUsd).toBeCloseTo(0, 2)
  })

  it('withholds the month-grained pool over a partial-month window', async () => {
    const on = await fetchKpiCore(t.db, scopeAll(), WINDOW, { ...OFF, copilotChargeback: true })
    expect(on.copilotPartialMonthUnavailable).toBe(true)
    expect(on.chargeableUsd).toBeCloseTo(on.anthropicChargeableUsd, 2)
  })

  it('takes the month floor from the §A clamp, not from the whole company', async () => {
    const [m] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email='sb@x.test'`
    const [inst] = await t.client<{ id: string }[]>`
      SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${m!.id}::uuid LIMIT 1`
    const [u] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='sb'`
    try {
      await t.client`INSERT INTO attribution_record
          (instance_id, teammate_id, region_id, org_unit_id, tool, model, token_type, tokens, cost_usd,
           fidelity_tier, cost_basis, ts_event, claude_session_id)
        VALUES (${inst!.id}::uuid, ${m!.id}::uuid, ${regionB}::uuid, ${u!.id}::uuid, 'claude-code',
                'claude-sonnet-4-6', 'input', 100, 2, 'tier-1', 'estimated',
                '2026-04-09T00:00:00Z'::timestamptz, 'conv-sb-april')`
      await rebuildUsageRollup(t.db)
      const mine = await fetchKpiCore(t.db, scopeA(), MONTH_WINDOW, OFF)
      const all = await fetchKpiCore(t.db, scopeAll(), MONTH_WINDOW, OFF)
      expect(all.monthFloor).toBe('2026-04')
      expect(mine.monthFloor).toBe('2026-06')
      expect(mine.genuineUsd).toBeCloseTo(11, 2)
      expect(all.genuineUsd).toBeCloseTo(14, 2)
    } finally {
      await t.client`DELETE FROM attribution_record WHERE claude_session_id = 'conv-sb-april'`
      await rebuildUsageRollup(t.db)
    }
  })
})

describe('the per-person cohort threads the §A clamp', () => {
  it('takes the cohort over ONE region, and over every region unclamped', async () => {
    const mine = await fetchPerPerson(t.db, clampAUsage(), MONTH_WINDOW)
    const all = await fetchPerPerson(t.db, wholeCompanyUsage, MONTH_WINDOW)
    expect(mine.medianUsd).toBeCloseTo(11, 2)
    expect(mine.top1).toBeCloseTo(1, 6)
    expect(all.top1).toBeCloseTo(11 / 14, 6)
  })

  it('counts the emitting subset within the clamp, never the company', async () => {
    const mine = await fetchPerPerson(t.db, clampAUsage(), MONTH_WINDOW)
    const all = await fetchPerPerson(t.db, wholeCompanyUsage, MONTH_WINDOW)
    expect(mine.emittingPeople).toBe(1)
    expect(all.emittingPeople).toBe(2)
  })

  it('divides by the same headcount the KPI row publishes', async () => {
    const scope = {
      usage: clampAUsage(),
      finance: clampA(),
      monthFloorKey: 'test:per-person:' + regionA,
    }
    const kpis = await fetchKpiCore(t.db, scope, MONTH_WINDOW, {
      copilotChargeback: false,
      momMonthRange: null,
      now: new Date('2026-07-15T00:00:00Z'),
    })
    const cohort = await fetchPerPerson(t.db, clampAUsage(), MONTH_WINDOW)
    expect(kpis.activeUsers).toBe(1)
    expect(cohort.top1).toBeCloseTo(1, 6)
  })

  it('withholds both deltas with no month anchor, rather than inventing an operand', async () => {
    const c = await fetchPerPerson(t.db, clampAUsage(), MONTH_WINDOW, { momMonthRange: null })
    expect(c.peopleMomDelta).toBeNull()
    expect(c.medianMomDeltaPct).toBeNull()
  })
})

describe('the driver axes thread the clamp, on every branch', () => {
  const usageA = () => clampedUsage(sql`u.region_id = ${regionA}::uuid`)

  it('ranks only in-scope teammates, and every teammate when unclamped', async () => {
    const mine = await fetchDrivers(t.db, usageA(), MONTH_WINDOW, 'teammate')
    const all = await fetchDrivers(t.db, wholeCompanyUsage, MONTH_WINDOW, 'teammate')
    expect(mine.rows.length).toBe(1)
    expect(mine.headlineUsd).toBeCloseTo(11, 2)
    expect(all.rows.length).toBe(2)
    expect(all.headlineUsd).toBeCloseTo(14, 2)
  })

  it('clamps the practice axis, which JOINs a second relation', async () => {
    const mine = await fetchDrivers(t.db, usageA(), MONTH_WINDOW, 'practice')
    const all = await fetchDrivers(t.db, wholeCompanyUsage, MONTH_WINDOW, 'practice')
    expect(mine.headlineUsd).toBeCloseTo(11, 2)
    expect(all.headlineUsd).toBeCloseTo(14, 2)
    expect(mine.rows.map((r) => r.label)).toEqual(['sa'])
  })

  it('clamps the model and surface axes', async () => {
    for (const axis of ['model', 'surface'] as const) {
      const mine = await fetchDrivers(t.db, usageA(), MONTH_WINDOW, axis)
      const all = await fetchDrivers(t.db, wholeCompanyUsage, MONTH_WINDOW, axis)
      expect(mine.headlineUsd, axis).toBeCloseTo(11, 2)
      expect(all.headlineUsd, axis).toBeCloseTo(14, 2)
    }
  })

  it('clamps the PROJECT axis, which hands the clamp to the spend seam', async () => {
    const mine = await fetchDrivers(t.db, usageA(), MONTH_WINDOW, 'project')
    const all = await fetchDrivers(t.db, wholeCompanyUsage, MONTH_WINDOW, 'project')
    expect(mine.headlineUsd).toBeCloseTo(11, 2)
    expect(all.headlineUsd).toBeCloseTo(14, 2)
    expect(all.rows.map((r) => r.label)).toEqual(['Untagged'])
  })

  it('ranks every region on the region axis, and shares sum to one', async () => {
    const all = await fetchDrivers(t.db, wholeCompanyUsage, MONTH_WINDOW, 'region')
    expect(all.rows.length).toBe(2)
    expect(all.headlineUsd).toBeCloseTo(14, 2)
    expect(all.rows.reduce((a, r) => a + r.sharePct, 0)).toBeCloseTo(1, 6)
  })

  it('reads the USAGE lane on every axis, never the bill lane', async () => {
    for (const axis of ['teammate', 'practice', 'model', 'surface', 'project', 'region'] as const) {
      const all = await fetchDrivers(t.db, wholeCompanyUsage, MONTH_WINDOW, axis)
      expect(all.headlineUsd, axis).toBeCloseTo(14, 2)
    }
  })
})

describe('scopeSql', () => {
  it('renders whole-company as a clause that is safe to AND', async () => {
    const rows = await t.db.execute<{ ok: boolean }>(
      sql`SELECT (${scopeSql(wholeCompanyUsage)} AND TRUE) AS ok`,
    )
    expect([...rows][0]!.ok).toBe(true)
  })

  it('PARENTHESISES a clamp, so an OR predicate cannot escape the window', async () => {
    const rows = await t.db.execute<{ ok: boolean }>(
      sql`SELECT (${scopeSql(clampedUsage(sql`TRUE OR FALSE`))} AND FALSE) AS ok`,
    )
    expect([...rows][0]!.ok).toBe(false)
  })

  it('renders a clamp as the predicate itself', async () => {
    const rows = await t.db.execute<{ ok: boolean }>(
      sql`SELECT (${scopeSql(clampedUsage(sql`1 = 2`))}) AS ok`,
    )
    expect([...rows][0]!.ok).toBe(false)
  })
})

describe('one implementation, not two', () => {
  const strip = (src: string) =>
    src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  const read = (f: string) => strip(readFileSync(resolve(__dirname, '../../..', f), 'utf8'))

  it.each(['server/reporting/regional.ts', 'server/reporting/across-regions.ts'])(
    '%s delegates every extracted series rather than re-issuing it',
    (file) => {
      const code = read(file)
      const extractedSignatures = [
        /SELECT to_char\(period_date, 'YYYY-MM-DD'\) AS day, tool/,
        /SELECT period_date AS day, SUM\(bill_usd\) AS charge/,
        /SELECT tool, SUM\(bill_usd\)::text AS charge/,
        /date_trunc\('week', ts_event\)::date::text AS week_start/,
        /COUNT\(DISTINCT u\.teammate_id\) AS active_users/,
        /to_char\(MAX\(ts_event\), 'YYYY-MM-DD'\) AS as_of/,
        /COALESCE\(SUM\(bill_usd\), 0\)::text AS anthropic/,
        /COALESCE\(SUM\(charge_usd\), 0\)::text AS copilot/,
        /SELECT u\.teammate_id::text AS key, COALESCE\(t\.display_name, t\.email\) AS label/,
        /SELECT NULL::text AS key, NULL::text AS label, u\.tool AS tool/,
        /SELECT u\.model AS key, u\.model AS label, u\.usage_provenance AS provenance/,
        /cou\.cost_owning_unit_name AS label, COALESCE\(SUM\(u\.cost_usd\), 0\)::text AS value, FALSE AS pooled/,
      ]
      for (const re of extractedSignatures) expect(code).not.toMatch(re)
    },
  )

  it('neither scope module still declares its own lane-order map', () => {
    for (const f of ['server/reporting/regional.ts', 'server/reporting/across-regions.ts']) {
      expect(read(f)).not.toContain('const LANE_ORDER')
    }
  })

  it('the §A and §B engines read their own lane and only their own', () => {
    const usage = read('server/reporting/engine/usage-series.ts')
    const coverage = read('server/reporting/engine/usage-coverage.ts')
    const drivers = read('server/reporting/engine/drivers.ts')
    const bill = read('server/reporting/engine/chargeback-series.ts')
    const scope = read('server/reporting/engine/scope.ts')
    const rollupFromBody = scope.slice(scope.indexOf('export function rollupFrom'))
    expect(rollupFromBody).toMatch(/sql\.raw\(`v_usage_rollup_current \$\{alias\}`\)/)
    expect(rollupFromBody.slice(0, 800)).not.toMatch(/v_finance_|attribution_record|v_complete_usage\b/)
    const ROLLUP = /\b(usage_rollup_daily|v_usage_rollup_current)\b|rollupFrom\(/
    expect(usage).toMatch(ROLLUP)
    expect(usage).not.toContain('v_finance_bill_chargeback')
    expect(coverage).toMatch(ROLLUP)
    expect(coverage).not.toMatch(/v_finance_/)
    expect(coverage).not.toContain('attribution_record')
    expect(coverage).not.toContain('attribution_aggregate')
    expect(drivers).toMatch(ROLLUP)
    expect(drivers).not.toMatch(/v_finance_/)
    expect(bill).toContain('v_finance_bill_chargeback')
    expect(bill).not.toContain('v_complete_usage')
    expect(bill).not.toContain('usage_rollup_daily')
    expect(bill).not.toContain('v_usage_rollup_current')
  })
})
