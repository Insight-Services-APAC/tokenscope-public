// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'

let t: TestDb
let regionApac: string
let regionEmea: string
let apacCc: string
let emeaCc: string
let alice: string
let bob: string

const WINDOW_MAY = { start: '2026-05-01', end: '2026-06-01' }
const WINDOW_MAY_FIRST_HALF = { start: '2026-05-01', end: '2026-05-16' }

async function meteredSectionA(scope: { regionId?: string; costOwningUnitId?: string }, window: { start: string; end: string }): Promise<number> {
  const rows = await t.client<{ total: string }[]>`
    SELECT COALESCE(SUM(cost_usd), 0)::text AS total FROM v_complete_usage
    WHERE ts_event >= ${window.start}::date AND ts_event < ${window.end}::date
      ${scope.regionId ? t.client`AND region_id = ${scope.regionId}::uuid` : t.client``}
      ${scope.costOwningUnitId ? t.client`AND cost_owning_unit_id = ${scope.costOwningUnitId}::uuid` : t.client``}
  `
  return Number(rows[0]!.total)
}

async function meteredSectionB(scope: { regionId?: string; costOwningUnitId?: string }, window: { start: string; end: string }): Promise<number> {
  const rows = await t.client<{ total: string }[]>`
    SELECT COALESCE(SUM(charge_usd), 0)::text AS total FROM v_finance_chargeback_month
    WHERE period_month >= ${window.start}::date AND period_month < ${window.end}::date
      AND tool NOT IN ('copilot-license', 'copilot-unclassified')
      ${scope.regionId ? t.client`AND region_id = ${scope.regionId}::uuid` : t.client``}
      ${scope.costOwningUnitId ? t.client`AND cost_owning_unit_id = ${scope.costOwningUnitId}::uuid` : t.client``}
  `
  return Number(rows[0]!.total)
}

async function globalSectionB(window: { start: string; end: string }): Promise<number> {
  const rows = await t.client<{ total: string }[]>`
    SELECT COALESCE(SUM(charge_usd), 0)::text AS total FROM v_finance_chargeback_month
    WHERE period_month >= ${window.start}::date AND period_month < ${window.end}::date
      AND tool <> 'copilot-unclassified'
  `
  return Number(rows[0]!.total)
}

beforeAll(async () => {
  t = await startTestDb()
  const c = t.client

  const mkRegion = async (code: string, name: string) => {
    await c`INSERT INTO region (code, display_name) VALUES (${code}, ${name})`
    const [r] = await c<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code = ${code}`
    return r!.id
  }
  regionApac = await mkRegion('mi-apac', 'Metered Invariant APAC')
  regionEmea = await mkRegion('mi-emea', 'Metered Invariant EMEA')

  const mkUnit = async (region: string, path: string, code: string) => {
    await c`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${region}::uuid, ${path}::ltree, ${code}, ${code}, 'bu', true)`
    const [r] = await c<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code = ${code}`
    return r!.id
  }
  apacCc = await mkUnit(regionApac, 'mi.apac', 'mi-apac-cc')
  emeaCc = await mkUnit(regionEmea, 'mi.emea', 'mi-emea-cc')

  const mkTeammate = async (region: string, unit: string, email: string) => {
    await c`INSERT INTO teammate (entra_oid, email, region_id, org_unit_id) VALUES ('oid-' || ${email}, ${email}, ${region}::uuid, ${unit}::uuid)`
    const [r] = await c<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email = ${email}`
    return r!.id
  }
  alice = await mkTeammate(regionApac, apacCc, 'alice@metered-invariant.test')
  bob = await mkTeammate(regionEmea, emeaCc, 'bob@metered-invariant.test')

  await c`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
    VALUES (gen_random_uuid(), 'oid-bob', ${bob}::uuid, 'claude-code', ${regionEmea}::uuid, ${emeaCc}::uuid, 'h', 'P')`
  const [{ id: bobInst }] = await c<{ id: string }[]>`SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id = ${bob}::uuid`
  await c`INSERT INTO attribution_record (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${bobInst}::uuid, ${bob}::uuid, ${regionEmea}::uuid, ${emeaCc}::uuid, ${emeaCc}::uuid, 'claude-code', 'claude-sonnet-4-6', 'input', 100000, 50, 'tier-1', 'estimated', '2026-05-06T00:00:00Z'::timestamptz, 'conv-bob-mi')`
  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source)
    VALUES (${bob}::uuid, '2026-05-06'::date, 'claude-code', 50000, 50000, 50, 'anthropic-analytics-api')`

  await c`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
    VALUES (gen_random_uuid(), 'oid-alice', ${alice}::uuid, 'claude-code', ${regionApac}::uuid, ${apacCc}::uuid, 'h', 'P')`
  const [{ id: aliceInst }] = await c<{ id: string }[]>`SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id = ${alice}::uuid`
  await c`INSERT INTO attribution_record (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${aliceInst}::uuid, ${alice}::uuid, ${regionApac}::uuid, ${apacCc}::uuid, ${apacCc}::uuid, 'claude-code', 'claude-sonnet-4-6', 'input', 300000, 150, 'tier-1', 'estimated', '2026-05-08T00:00:00Z'::timestamptz, 'conv-alice-mi')`
  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source)
    VALUES (${alice}::uuid, '2026-05-08'::date, 'claude-code', 200000, 200000, 100, 'anthropic-analytics-api')`

  await c`INSERT INTO provider_enterprise (provider, external_id, display_name) VALUES ('github', 'mi-ent', 'MI Enterprise')`
  const [{ id: entId }] = await c<{ id: string }[]>`SELECT id::text AS id FROM provider_enterprise WHERE external_id = 'mi-ent'`
  await c`INSERT INTO provider_org (provider, external_org_id, display_name, provider_enterprise_id, cost_owning_unit_id)
    VALUES ('github', 'mi-org', 'MI Org', ${entId}::uuid, ${apacCc}::uuid)`
  await c`INSERT INTO copilot_pool_bill (month, provider_enterprise_id, cost_owning_unit_id, seats, license_net_usd, overage_net_usd, included_allowance_usd, usage_gross_usd)
    VALUES ('2026-05-01'::date, ${entId}::uuid, ${apacCc}::uuid, 5, 500, 0, 350, 0)`
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('§A(metered) ≥ §B(metered) — the corrected R1-H1 invariant', () => {
  it('the GLOBAL (licence-included) form is FALSE on this fixture — demonstrating why it must never be asserted', async () => {
    const a = await meteredSectionA({}, WINDOW_MAY)
    const bGlobal = await globalSectionB(WINDOW_MAY)
    expect(a).toBe(200)
    expect(bGlobal).toBe(650)
    expect(a).toBeLessThan(bGlobal)
  })

  it('holds whole-company, metered (licence excluded)', async () => {
    const a = await meteredSectionA({}, WINDOW_MAY)
    const b = await meteredSectionB({}, WINDOW_MAY)
    expect(b).toBe(150)
    expect(a).toBeGreaterThanOrEqual(b)
    expect(a).toBe(200)
  })

  it('holds per REGION scope, metered', async () => {
    const aApac = await meteredSectionA({ regionId: regionApac }, WINDOW_MAY)
    const bApac = await meteredSectionB({ regionId: regionApac }, WINDOW_MAY)
    expect(aApac).toBeGreaterThanOrEqual(bApac)
    expect(aApac).toBe(150)
    expect(bApac).toBe(100)

    const aEmea = await meteredSectionA({ regionId: regionEmea }, WINDOW_MAY)
    const bEmea = await meteredSectionB({ regionId: regionEmea }, WINDOW_MAY)
    expect(aEmea).toBeGreaterThanOrEqual(bEmea)
    expect(aEmea).toBe(50)
    expect(bEmea).toBe(50)
  })

  it('holds per COST-OWNING-UNIT scope, metered', async () => {
    const aApacCc = await meteredSectionA({ costOwningUnitId: apacCc }, WINDOW_MAY)
    const bApacCc = await meteredSectionB({ costOwningUnitId: apacCc }, WINDOW_MAY)
    expect(aApacCc).toBeGreaterThanOrEqual(bApacCc)

    const aEmeaCc = await meteredSectionA({ costOwningUnitId: emeaCc }, WINDOW_MAY)
    const bEmeaCc = await meteredSectionB({ costOwningUnitId: emeaCc }, WINDOW_MAY)
    expect(aEmeaCc).toBeGreaterThanOrEqual(bEmeaCc)
  })

  it('holds over a NON-month-aligned partial window', async () => {
    const a = await meteredSectionA({}, WINDOW_MAY_FIRST_HALF)
    const b = await meteredSectionB({}, WINDOW_MAY_FIRST_HALF)
    expect(a).toBeGreaterThanOrEqual(b)
    expect(a).toBe(200)
    expect(b).toBe(150)
  })

  it('the licence charge itself never appears on the §A side, at any scope (there is nothing to net it against)', async () => {
    const aApacCc = await meteredSectionA({ costOwningUnitId: apacCc }, WINDOW_MAY)
    expect(aApacCc).toBe(150)
  })
})
