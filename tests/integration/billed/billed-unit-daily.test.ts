// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { fetchFinanceBillCheck, fetchFinanceCous } from '../../../server/reporting/finance'
import { runBilledUnitRollup } from '../../../server/billed/billed-unit-writer'
import {
  billedByUnit,
  billedPartialMonths,
  billedTotal,
  microsoftSigned,
} from '../../../server/billed/billed-unit-reader'
import { billedMonthly } from '../../../server/billed/billed-series'
import { billedSettled } from '../../../server/billed/billed-settled'
import { isChargeableRow } from '../../../server/billed/billed-classes'

type Tx = PostgresJsDatabase<Record<string, unknown>>

const REGION = '9a1e0000-0000-4000-8000-000000000001'
const REGION2 = '9a1e0000-0000-4000-8000-000000000002'
const BU_A = '9a1e0000-0000-4000-8000-0000000000a1'
const BU_B = '9a1e0000-0000-4000-8000-0000000000b1'
const BU_C = '9a1e0000-0000-4000-8000-0000000000c1'
const PLAIN = '9a1e0000-0000-4000-8000-0000000000d1'
const T_A = '9a1e0000-0000-4000-8000-0000000000a2'
const T_B = '9a1e0000-0000-4000-8000-0000000000b2'
const T_C = '9a1e0000-0000-4000-8000-0000000000c2'
const T_U = '9a1e0000-0000-4000-8000-0000000000d2'
const ENT = '9a1e0000-0000-4000-8000-0000000000e1'
const ORG = '9a1e0000-0000-4000-8000-0000000000e2'

const NOW = new Date('2026-06-14T13:00:00.000Z')
const MAY = { from: '2026-05-01', to: '2026-06-01' }
const JUNE = { from: '2026-06-01', to: '2026-07-01' }
const ALL = { kind: 'platform' } as const

let t: TestDb
let tx: Tx

const run = () => runBilledUnitRollup(t.db, { now: NOW })

const MAY_WIN = { startIso: '2026-05-01T00:00:00.000Z', endIso: '2026-06-01T00:00:00.000Z' }

async function spend(teammate: string, date: string, usd: number) {
  await t.client`
    INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source)
    VALUES (${teammate}::uuid, ${date}::date, 'claude-code', 1, 1, ${usd}, 'anthropic-analytics-api')`
}

async function registerOrg(externalOrgId: string) {
  await t.client`
    INSERT INTO provider_org (provider, external_org_id, display_name, api_kind, reconciliation_mode)
    VALUES ('anthropic', ${externalOrgId}, ${externalOrgId}, 'claude-code-admin', 'reconciled')`
}

async function reset() {
  await t.client`DELETE FROM actual_spend`
  await t.client`DELETE FROM copilot_overage_allocation`
  await t.client`DELETE FROM copilot_pool_bill`
  await t.client`DELETE FROM usage_unit_daily`
  await t.client`DELETE FROM m365_funding_month`
  await t.client`DELETE FROM billed_unit_daily`
  await t.client`DELETE FROM billed_unit_dirty`
  await t.client`DELETE FROM billed_day_coverage`
  await t.client`DELETE FROM provider_source_observation`
  await t.client`DELETE FROM provider_org WHERE external_org_id IN ('org-1', 'org-2')`
  await t.client`UPDATE teammate SET org_unit_id = ${BU_A}::uuid WHERE id = ${T_A}::uuid`
  await t.client`UPDATE preview_feature_setting SET m365_copilot = false WHERE key = 'policy'`
  await run()
}

async function seedBills() {
  await spend(T_A, '2026-05-10', 50)
  await spend(T_A, '2026-05-11', 30)
  await spend(T_B, '2026-05-10', 20)
  await spend(T_U, '2026-05-10', 7)
  await spend(T_C, '2026-05-10', 9)
  await spend(T_A, '2026-06-01', 11)
  await t.client`
    INSERT INTO copilot_pool_bill
      (month, provider_enterprise_id, provider_org_id, cost_owning_unit_id, seats,
       license_net_usd, overage_net_usd, unclassified_net_usd, included_allowance_usd, usage_gross_usd)
    VALUES ('2026-05-01'::date, ${ENT}::uuid, ${ORG}::uuid, ${BU_A}::uuid, 5, 200, 100, 55, 400, 350)`
  await t.client`
    INSERT INTO copilot_pool_bill (month, provider_enterprise_id, provider_org_id, cost_owning_unit_id, seats, license_net_usd)
    VALUES ('2026-05-01'::date, ${ENT}::uuid, NULL, NULL, 2, 10)`
  await run()
}

async function turnMicrosoftOn() {
  await t.client`UPDATE preview_feature_setting SET m365_copilot = true WHERE key = 'policy'`
  await t.client`INSERT INTO m365_tenant (tenant_id, display_name) VALUES ('9a1e0000-0000-4000-8000-0000000000f1', 'Fixture') ON CONFLICT DO NOTHING`
  await t.client`DELETE FROM m365_price`
  await t.client`INSERT INTO m365_price (kind, effective_month, usd_per_unit) VALUES ('credit', '2026-05-01', 0.01)`
}

async function indicative(day: string, unit: string | null, usd: number, credits: number) {
  await t.client`
    INSERT INTO usage_unit_daily (day, tool, region_id, cost_owning_unit_id, usage_provenance, cost_usd, tokens, record_count, credits)
    VALUES (${day}::date, 'm365-copilot', ${REGION}::uuid, ${unit}::uuid, 'provider-usage', ${usd}, 0, 1, ${credits})`
}

beforeAll(async () => {
  t = await startTestDb()
  tx = t.db as unknown as Tx
  await t.client`INSERT INTO region (id, code, display_name) VALUES (${REGION}::uuid, 'b1', 'B1'), (${REGION2}::uuid, 'b2', 'B2')`
  await t.client`
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit) VALUES
      (${BU_A}::uuid, ${REGION}::uuid, 'ba', 'ba', 'BU A', 'bu', TRUE),
      (${BU_B}::uuid, ${REGION}::uuid, 'bb', 'bb', 'BU B', 'bu', TRUE),
      (${BU_C}::uuid, ${REGION2}::uuid, 'bc', 'bc', 'BU C', 'bu', TRUE),
      (${PLAIN}::uuid, ${REGION}::uuid, 'plain', 'plain', 'No BU', 'team', FALSE)`
  await t.client`
    INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id, role) VALUES
      (${T_A}::uuid, 'oid-b-a', 'a@example.com', ${REGION}::uuid, ${BU_A}::uuid, 'developer'),
      (${T_B}::uuid, 'oid-b-b', 'b@example.com', ${REGION}::uuid, ${BU_B}::uuid, 'developer'),
      (${T_C}::uuid, 'oid-b-c', 'c@example.com', ${REGION2}::uuid, ${BU_C}::uuid, 'developer'),
      (${T_U}::uuid, 'oid-b-u', 'u@example.com', ${REGION}::uuid, ${PLAIN}::uuid, 'developer')`
  await t.client`
    INSERT INTO provider_enterprise (id, provider, external_id, display_name) VALUES (${ENT}::uuid, 'github', 'billed-ent', 'Billed Ent')`
  await t.client`
    INSERT INTO provider_org (id, provider, external_org_id, display_name, provider_enterprise_id, cost_owning_unit_id)
    VALUES (${ORG}::uuid, 'github', 'billed-org', 'Billed Org', ${ENT}::uuid, ${BU_A}::uuid)`
  await t.client`
    INSERT INTO preview_feature_setting (key, m365_copilot) VALUES ('policy', false)
    ON CONFLICT (key) DO UPDATE SET m365_copilot = false`
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('equality with the live finance functions', () => {
  beforeAll(async () => {
    await reset()
    await seedBills()
  })

  it('per tool, units plus unallocated equal the tool total, and the totals equal Finance', async () => {
    const rows = await billedByUnit(tx, MAY, ALL)
    const live = await fetchFinanceCous(tx, MAY_WIN, { copilotChargeback: true })
    const sum = (provider: string, unit: string | null) =>
      rows.filter((r) => r.provider === provider && r.unitId === unit).reduce((a, r) => a + r.amountUsd, 0)
    for (const cou of live) {
      expect(sum('anthropic', cou.couId)).toBeCloseTo(cou.anthropicUsd, 6)
      expect(sum('github', cou.couId)).toBeCloseTo(cou.copilotUsd, 6)
    }
    expect(rows.some((r) => r.unitId === null && r.provider === 'anthropic')).toBe(true)
    expect(rows.some((r) => r.unitId === null && r.provider === 'github')).toBe(true)

    const anthropic = await billedTotal(tx, MAY, 'anthropic')
    const github = await billedTotal(tx, MAY, 'github')
    const check = await fetchFinanceBillCheck(tx, MAY_WIN, { today: '2026-12-22' })
    expect(anthropic.billedUsd + github.billedUsd).toBeCloseTo(check.chargebackUsd, 6)
    expect(anthropic.billedUsd).toBeCloseTo(116, 6)
    expect(github.billedUsd).toBeCloseTo(365, 6)
  })

  it('keeps seats apart from metered credits, and lands a monthly bill as one month row', async () => {
    const rows = await billedByUnit(tx, MAY, { kind: 'units', unitIds: [BU_A] }, { classes: ['seat', 'metered', 'unclassified'] })
    const seat = rows.find((r) => r.tool === 'copilot-license')!
    expect(seat).toMatchObject({ costClass: 'seat', grain: 'month', amountUsd: 200, seats: 5 })
    expect(rows.find((r) => r.tool === 'copilot-usage')).toMatchObject({ costClass: 'metered', amountUsd: 100 })
    expect(rows.find((r) => r.tool === 'copilot-unclassified')).toMatchObject({ costClass: 'unclassified', amountUsd: 55 })
    const [day] = await t.client<{ day: string }[]>`
      SELECT day::text FROM billed_unit_daily WHERE tool = 'copilot-license' LIMIT 1`
    expect(day!.day).toBe('2026-05-01')
  })

  it('a window that cuts a month reports the cut and counts month rows by their month start', async () => {
    const cut = { from: '2026-05-10', to: '2026-05-20' }
    expect(await billedPartialMonths(tx, cut, ALL)).toEqual(['2026-05-01'])
    expect((await billedTotal(tx, JUNE, 'github')).billedUsd).toBe(0)
  })

  it('scopes explicitly by region and by unit', async () => {
    const r2 = await billedByUnit(tx, MAY, { kind: 'region', regionId: REGION2 })
    expect(r2.map((r) => r.unitId)).toEqual([BU_C])
    const a = await billedByUnit(tx, MAY, { kind: 'units', unitIds: [BU_A] })
    expect(a.every((r) => r.unitId === BU_A)).toBe(true)
  })

  it('a second run changes nothing', async () => {
    const before = await t.client`SELECT * FROM billed_unit_daily ORDER BY day, tool, cost_class`
    const result = await run()
    expect(result.rebuilt).toEqual([])
    expect(await t.client`SELECT * FROM billed_unit_daily ORDER BY day, tool, cost_class`).toEqual(before)
  })
})

describe('provider corrections and moves', () => {
  beforeAll(async () => {
    await reset()
    await seedBills()
  })

  it('a correction to a closed month moves the aggregate to equal the live figure', async () => {
    await t.client`UPDATE actual_spend SET cost_usd = 80 WHERE teammate_id = ${T_A}::uuid AND date = '2026-05-10'`
    await t.client`
      UPDATE copilot_pool_bill SET license_net_usd = 250 WHERE provider_org_id = ${ORG}::uuid`
    await run()
    const check = await fetchFinanceBillCheck(tx, MAY_WIN, { today: '2026-12-22' })
    const a = await billedTotal(tx, MAY, 'anthropic')
    const g = await billedTotal(tx, MAY, 'github')
    expect(a.billedUsd + g.billedUsd).toBeCloseTo(check.chargebackUsd, 6)
    expect(a.billedUsd).toBeCloseTo(146, 6)
    expect(g.seatUsd).toBeCloseTo(260, 6)
  })

  it('a fractional licence quantity reaches the per-unit and monthly readers unrounded', async () => {
    await t.client`UPDATE copilot_pool_bill SET seats = 5.483871 WHERE provider_org_id = ${ORG}::uuid`
    await run()
    const unit = (await billedByUnit(tx, MAY, ALL)).find((r) => r.costClass === 'seat' && r.unitId === BU_A)
    expect(unit!.seats).toBe(5.483871)
    const month = (await billedMonthly(tx, MAY)).find((r) => r.costClass === 'seat')
    expect(month!.seats).toBe(5.483871)
  })

  it('a person who moves takes their past bill to the new Business Unit', async () => {
    await t.client`UPDATE teammate SET org_unit_id = ${BU_B}::uuid WHERE id = ${T_A}::uuid`
    const result = await run()
    expect(result.placementMoves).toBeGreaterThan(0)
    const live = await fetchFinanceCous(tx, MAY_WIN, { copilotChargeback: true })
    const rows = await billedByUnit(tx, MAY, ALL)
    for (const cou of live) {
      const mine = rows.filter((r) => r.provider === 'anthropic' && r.unitId === cou.couId)
      expect(mine.reduce((a, r) => a + r.amountUsd, 0)).toBeCloseTo(cou.anthropicUsd, 6)
    }
  })
})

describe('Microsoft is indicative and never in a chargeable total', () => {
  beforeAll(async () => {
    await reset()
    await seedBills()
  })

  it('writes and shows nothing while the switch is off', async () => {
    await indicative('2026-05-10', BU_A, 3, 300)
    await run()
    expect(await billedByUnit(tx, MAY, ALL, { classes: ['indicative'] })).toEqual([])
    expect(await microsoftSigned(tx, '2026-05-01')).toBeNull()
  })

  it('with the switch on, per-unit rows exist and no billed total changes', async () => {
    const before = await billedTotal(tx, MAY, null)
    await turnMicrosoftOn()
    await t.client`INSERT INTO m365_funding_month (month, funding_class, credits) VALUES ('2026-05-01', 'prepaid', 1000)`
    await run()
    const rows = await billedByUnit(tx, MAY, ALL, { classes: ['indicative'] })
    expect(rows.map((r) => [r.unitId, r.amountUsd, r.credits])).toEqual([[BU_A, 3, 300]])
    expect(await billedTotal(tx, MAY, null)).toEqual(before)
    for (const r of rows) expect(isChargeableRow(r, 'chargeback')).toBe(false)
  })

  it('signed figure is the company line minus unit amounts; people in no unit stay in the remainder', async () => {
    await indicative('2026-05-11', null, 2, 200)
    await indicative('2026-05-11', BU_B, 1, 100)
    await run()
    const s = await microsoftSigned(tx, '2026-05-01')
    expect(s?.companyLineUsd).toBeCloseTo(10, 6)
    expect(s?.unitIndicativeUsd).toBeCloseTo(4, 6)
    expect(s?.signedUsd).toBeCloseTo(6, 6)
    expect(s?.unallocatedUsd).toBeCloseTo(6, 6)
    expect(s?.fundingCaughtUp).toBe(true)
  })

  it('negative case: the screen figure floors at zero, the signed figure stays negative', async () => {
    await indicative('2026-05-12', BU_A, 20, 2000)
    await run()
    const s = await microsoftSigned(tx, '2026-05-01')
    expect(s?.signedUsd).toBeCloseTo(-14, 6)
    expect(s?.unallocatedUsd).toBe(0)
    expect(s?.fundingCaughtUp).toBe(false)
  })
})

describe('settled days', () => {
  beforeAll(async () => {
    await reset()
    await registerOrg('org-1')
    await t.client`
      INSERT INTO provider_source_observation (kind, source, observed_at)
      VALUES ('pull', 'anthropic-analytics-api:org-1', '2026-06-10T12:00:00Z')`
    await run()
  })

  it('a day is complete only after a pull that reached it succeeded after it ended', async () => {
    const s = await billedSettled(tx, NOW, { from: '2026-06-01', to: '2026-06-15' })
    expect(s.anthropic.completeDays.at(-1)).toBe('2026-06-09')
    expect(s.anthropic.completeDays).not.toContain('2026-06-10')
    expect(s.github.completeDays).toEqual([])
    expect(s.github.settledThrough).toBeNull()
  })

  it('a day one day old is not settled; the rule is day + 3 <= today', async () => {
    const s = await billedSettled(tx, new Date('2026-06-11T13:00:00Z'), { from: '2026-06-01', to: '2026-06-15' })
    expect(s.anthropic.settledThrough).toBe('2026-06-08')
  })

  it('days a failed pull never reached stay incomplete even when old', async () => {
    const s = await billedSettled(tx, new Date('2026-06-20T00:00:00Z'), { from: '2026-06-01', to: '2026-06-20' })
    expect(s.anthropic.completeDays).not.toContain('2026-06-12')
    expect(s.anthropic.settledThrough).toBe('2026-06-09')
  })
})

describe('coverage needs every source that should have answered', () => {
  const GH_NOW = new Date('2026-06-14T13:00:00Z')

  beforeAll(async () => {
    await reset()
  })

  it('a reconciled Anthropic org that never answered blocks coverage, even beside a healthy one', async () => {
    await registerOrg('org-1')
    await registerOrg('org-2')
    await t.client`
      INSERT INTO provider_source_observation (kind, source, observed_at)
      VALUES ('pull', 'anthropic-analytics-api:org-1', '2026-06-10T12:00:00Z')`
    await run()
    const s = await billedSettled(tx, GH_NOW, { from: '2026-06-01', to: '2026-06-15' })
    expect(s.anthropic.completeDays).toEqual([])
    await t.client`
      INSERT INTO provider_source_observation (kind, source, observed_at)
      VALUES ('pull', 'anthropic-analytics-api:org-2', '2026-06-11T12:00:00Z')`
    await run()
    const after = await billedSettled(tx, GH_NOW, { from: '2026-06-01', to: '2026-06-15' })
    expect(after.anthropic.completeDays.at(-1)).toBe('2026-06-09')
  })

  it('coverage is the intersection of every source window, not the oldest pull applied to all', async () => {
    await t.client`DELETE FROM billed_day_coverage`
    await t.client`DELETE FROM provider_source_observation`
    await t.client`
      INSERT INTO provider_source_observation (kind, source, observed_at)
      VALUES ('pull', 'anthropic-analytics-api:org-1', '2026-06-10T12:00:00Z'),
             ('pull', 'anthropic-analytics-api:org-2', '2026-06-13T12:00:00Z')`
    await run()
    const s = await billedSettled(tx, GH_NOW, { from: '2026-05-01', to: '2026-06-15' })
    const first = s.anthropic.completeDays[0]
    expect(first).toBe('2026-05-14')
    expect(s.anthropic.completeDays.at(-1)).toBe('2026-06-09')
  })

  it('an unregistered source with spend in the window blocks coverage', async () => {
    await reset()
    await registerOrg('org-1')
    await t.client`
      INSERT INTO provider_source_observation (kind, source, observed_at)
      VALUES ('pull', 'anthropic-analytics-api:org-1', '2026-06-10T12:00:00Z')`
    await t.client`
      INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source)
      VALUES (${T_A}::uuid, '2026-06-08'::date, 'claude-code', 1, 1, 1, 'anthropic-analytics-api:org-gone')`
    await run()
    const s = await billedSettled(tx, GH_NOW, { from: '2026-06-01', to: '2026-06-15' })
    expect(s.anthropic.completeDays).toEqual([])
  })

  it('a legacy source with no spend in the window does not cap coverage', async () => {
    await reset()
    await registerOrg('org-1')
    await t.client`
      INSERT INTO provider_source_observation (kind, source, observed_at)
      VALUES ('pull', 'anthropic-analytics-api', '2026-01-10T12:00:00Z'),
             ('pull', 'anthropic-analytics-api:org-1', '2026-06-10T12:00:00Z')`
    await run()
    const s = await billedSettled(tx, GH_NOW, { from: '2026-06-01', to: '2026-06-15' })
    expect(s.anthropic.completeDays.at(-1)).toBe('2026-06-09')
  })

  it('a reconciled GitHub enterprise that never recorded a pull blocks GitHub coverage', async () => {
    await t.client`UPDATE provider_enterprise SET reconciliation_mode = 'reconciled' WHERE id = ${ENT}::uuid`
    await run()
    expect((await billedSettled(tx, GH_NOW, { from: '2026-05-01', to: '2026-06-15' })).github.completeDays).toEqual([])
    await t.client`
      INSERT INTO provider_source_observation (kind, source, observed_at)
      VALUES ('pull', ${'copilot-pool-bill:' + ENT}, '2026-06-12T12:00:00Z')`
    await run()
    const s = await billedSettled(tx, GH_NOW, { from: '2026-05-01', to: '2026-06-15' })
    expect(s.github.completeDays).toContain('2026-05-01')
    expect(s.github.completeDays.at(-1)).toBe('2026-06-11')
  })
})

describe('Copilot allocation changes dirty the month', () => {
  beforeAll(async () => {
    await reset()
    await seedBills()
  })

  it('recomputing an overage allocation marks its month so the units move with it', async () => {
    await t.client`
      INSERT INTO copilot_overage_allocation (provider_enterprise_id, month, cost_owning_unit_id, policy, allocated_usd, overage_net_usd)
      VALUES (${ENT}::uuid, '2026-05-01', ${BU_B}::uuid, 'consumption-share', 100, 100)`
    const dirty = await t.client`SELECT month::text AS month, scope FROM billed_unit_dirty`
    expect(dirty.map((r) => [r.month, r.scope])).toContainEqual(['2026-05-01', 'bill'])
    await run()
    const live = await fetchFinanceCous(tx, MAY_WIN, { copilotChargeback: true })
    const rows = await billedByUnit(tx, MAY, ALL)
    for (const cou of live) {
      const mine = rows.filter((r) => r.provider === 'github' && r.unitId === cou.couId)
      expect(mine.reduce((a, r) => a + r.amountUsd, 0)).toBeCloseTo(cou.copilotUsd, 6)
    }
  })
})
