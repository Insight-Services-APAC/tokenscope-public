// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup, rebuildUsageRollup } from '../helpers/usage-rollup'
import { injectTestSession } from '../../helpers/auth'
import { grantReportAccess } from '../helpers/report-access'
import type { Session } from '../../../server/utils/auth'
import regionalHandler from '../../../server/api/v1/reports/region/index.get'
import driversHandler from '../../../server/api/v1/reports/region/drivers.get'
import regionalTrendHandler from '../../../server/api/v1/reports/region/trend.get'
import regionalSeasonalityHandler from '../../../server/api/v1/reports/region/seasonality.get'
import exportHandler from '../../../server/api/v1/reports/export.get'
import metaHandler from '../../../server/api/v1/reports/meta.get'
import { resolveRegionalScope, fetchRegionalExceptions } from '../../../server/reporting/regional'
import {
  MODEL_GAP_REASON_LABELS,
  UNATTRIBUTED_MODEL_KEY,
  UNATTRIBUTED_MODEL_LABEL,
} from '../../../shared/reports/model-attribution'

const isoDow0 = (d: string) => (new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7

let t: TestDb
let regionA = ''
let regionB = ''
let unitA = ''
let unitAsub = ''
let unitB = ''
let alice = ''
let dave = ''
let projA = ''
// why(rbac): a dedicated teammate for platform-admin; grants are keyed on teammate id, and the shared sess() sentinel also backs this file's 403 cases.
let finopsElevatedId = ''

const ev = (session: Session, query = '') => {
  const url = '/x' + (query ? `?${query}` : '')
  const headers: Record<string, string> = { host: 'localhost:3450', origin: 'http://localhost:3450' }
  const e = {
    method: 'GET',
    path: url,
    context: { params: {} },
    node: {
      req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, get headers() { return { ...headers } } },
      res: { _headers: {} as Record<string, unknown>, statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, appendHeader() {}, get headersSent() { return false } },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as unknown as Parameters<typeof regionalHandler>[0]
}
const sess = (role: string, orgPath: string, regionId: string, teammateId = '00000000-0000-0000-0000-000000000009'): Session =>
  ({ teammateId, email: 'x@x.test', displayName: 'X', role, regionId, orgPath, issuedAt: new Date().toISOString() } as unknown as Session)

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url

  const mkRegion = async (code: string, name: string) => {
    await t.client`INSERT INTO region (code, display_name) VALUES (${code}, ${name})`
    const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code=${code}`
    return r!.id
  }
  regionA = await mkRegion('ra', 'Region A')
  regionB = await mkRegion('rb', 'Region B')

  const mkUnit = async (region: string, path: string, code: string, costOwning: boolean, type = 'bu', parent: string | null = null) => {
    await t.client`INSERT INTO org_unit (region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${region}::uuid, ${parent}::uuid, ${path}::ltree, ${code}, ${code}, ${type}, ${costOwning})`
    const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE region_id=${region}::uuid AND code=${code}`
    return r!.id
  }
  const s3RegionARootId = await mkUnit(regionA, 'ra_root', '__s3_root__', false, 'holding')
  unitA = await mkUnit(regionA, 'a', 'a', true, 'bu', s3RegionARootId)
  unitAsub = await mkUnit(regionA, 'a.sub', 'a-sub', false, 'team', unitA)
  unitB = await mkUnit(regionB, 'b', 'b', true)

  const mkTeammate = async (region: string, unit: string, email: string) => {
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      VALUES ('oid-'||${email}, ${email}, ${email}, ${region}::uuid, ${unit}::uuid, true)`
    const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${email}`
    return r!.id
  }
  alice = await mkTeammate(regionA, unitA, 'alice@a.test')
  dave = await mkTeammate(regionA, unitAsub, 'dave@a.test')
  const bob = await mkTeammate(regionB, unitB, 'bob@b.test')
  await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, is_active)
    VALUES ('00000000-0000-0000-0000-000000000009'::uuid, 'oid-default-caller', 'caller@a.test', 'Caller', ${regionA}::uuid, ${unitA}::uuid, true)`

  await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, role, is_active)
    VALUES ('oid-finops-elevated', 'finops-elevated@a.test', 'Finops Elevated', ${regionA}::uuid, ${unitA}::uuid, 'platform-admin', true)`
  ;[{ id: finopsElevatedId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email='finops-elevated@a.test'`
  await grantReportAccess(t.client, finopsElevatedId)

  await t.client`INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
    VALUES ('PROJ-A', 'hash-a', 'Project A', 'billable', ${regionA}::uuid, ${unitA}::uuid)`
  ;[{ id: projA }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM project WHERE code='PROJ-A'`

  const mkInstance = async (teammateId: string, region: string, unit: string) => {
    await t.client`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
      VALUES (gen_random_uuid(), 'p', ${teammateId}::uuid, 'claude-code', ${region}::uuid, ${unit}::uuid, 'h', 'P')`
    const [r] = await t.client<{ id: string }[]>`SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${teammateId}::uuid LIMIT 1`
    return r!.id
  }
  const aliceInst = await mkInstance(alice, regionA, unitA)
  const bobInst = await mkInstance(bob, regionB, unitB)

  const ar = async (inst: string, tm: string, region: string, unit: string, model: string, cost: number, day: string, projectId: string | null) => {
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES (${inst}::uuid, ${tm}::uuid, ${region}::uuid, ${unit}::uuid, ${projectId}::uuid, 'claude-code', ${model}, 'input', 1000, ${cost}, 'tier-1', 'estimated', ${day}::timestamptz, ${'conv-' + tm + day})`
  }
  await ar(aliceInst, alice, regionA, unitA, 'claude-sonnet-4-6', 10, '2026-06-05T00:00:00Z', projA)
  await ar(aliceInst, alice, regionA, unitA, 'claude-opus-4-6', 5, '2026-06-06T00:00:00Z', null)
  await ar(aliceInst, alice, regionA, unitA, 'claude-sonnet-4-6', 20, '2026-07-02T00:00:00Z', projA)
  await ar(bobInst, bob, regionB, unitB, 'claude-sonnet-4-6', 8, '2026-07-02T00:00:00Z', null)

  const uu = async (day: string, cost: number) => {
    await t.client`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source, model_gap_reason)
      VALUES (${dave}::uuid, ${regionA}::uuid, ${unitAsub}::uuid, ${day}::date, 'copilot-cli', ${cost}, 0, 'api-reconciled', 'provider-day-grain')`
  }
  await uu('2026-06-15', 15)
  await uu('2026-07-10', 30)

  await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${alice}::uuid, '2026-07-01'::date, 'claude-code', 500, 500, 12, 'anthropic-analytics-api', false)`
  await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${alice}::uuid, '2026-06-10'::date, 'claude-code', 400, 400, 8, 'anthropic-analytics-api', false)`

  await t.client`INSERT INTO provider_enterprise (provider, external_id, display_name)
    VALUES ('github', 'ent-x', 'Enterprise X')`
  const [{ id: entId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM provider_enterprise WHERE external_id='ent-x'`
  await t.client`INSERT INTO copilot_pool_bill (month, provider_enterprise_id, provider_org_id, cost_owning_unit_id, seats, license_net_usd, overage_net_usd, included_allowance_usd, usage_gross_usd)
    VALUES ('2026-07-01'::date, ${entId}::uuid, NULL, ${unitA}::uuid, 5, 100, 20, 80, 90)`

  await buildUsageRollup(t.db)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

interface Kpis { genuineUsd: number; chargeableUsd: number; anthropicChargeableUsd: number; tokens: number; activeUsers: number; momDeltaPct: number | null; chargeMomDeltaPct: number | null; billedTeammates: number; billedTokens: number; avgChargePerBilledUser: number }
interface DailyMetric { day: string; genuineUsd: number; tokens: number; activeUsers: number }
interface ChargeDaily { day: string; chargeUsd: number }
interface ChargeDow { dow: number; chargeUsd: number }
interface PerPerson {
  medianUsd: number
  top1: number
  top5: number
  top10: number
  emittingPeople: number
  peopleMomDelta: number | null
  medianMomDeltaPct: number | null
}
interface RegionalResp {
  kpis: Kpis
  perPerson?: PerPerson
  copilot: { mode: string; pending: boolean; chargeableUsd: number | null }
  chargebackProviderSplit: { anthropicUsd: number; copilotUsd: number | null }
  region: { id: string } | null
  regionOptions: { id: string }[]
  practices: { key: string; label: string; value: number }[]
  chargebackByCostCentre: { key: string; label: string; value: number }[]
  dailyMetrics: DailyMetric[]
  chargeDaily: ChargeDaily[]
  drill: { ouId: string } | null
}
interface TrendResp { series: unknown[]; chargeSeries: ChargeDaily[] }
interface SeasonalityResp { chargeDow: ChargeDow[] }
interface DriversResp { axis: string; headlineUsd: number; rows: { key: string; label: string; usd: number; sharePct: number; spendClass: string; gap_reason?: string | null }[] }

const adminA = () => sess('admin', 'a', regionA)

describe('GET /reports/region — the per-person cohort follows the caller clamp', () => {
  it("a developer's cohort is their subtree alone, not the region", async () => {
    const r = (await regionalHandler(
      ev(sess('developer', 'a.sub', regionA), 'month=2026-07'),
    )) as unknown as RegionalResp
    expect(r.kpis.activeUsers).toBe(1)
    expect(r.perPerson!.medianUsd).toBeCloseTo(30, 2)
    expect(r.perPerson!.top1).toBeCloseTo(1, 6)
  })

  it("a manager's cohort is their whole subtree, and no wider", async () => {
    const r = (await regionalHandler(
      ev(sess('manager', 'a', regionA), 'month=2026-07'),
    )) as unknown as RegionalResp
    expect(r.kpis.activeUsers).toBe(2)
    expect(r.perPerson!.top1).toBeCloseTo(30 / 50, 6)
    expect(r.perPerson!.top1).not.toBeCloseTo(1, 6)
  })

  it('divides by the SAME headcount the KPI row publishes', async () => {
    const r = (await regionalHandler(
      ev(adminA(), 'month=2026-07'),
    )) as unknown as RegionalResp
    expect(r.kpis.activeUsers).toBe(2)
    expect(r.perPerson!.emittingPeople).toBeLessThanOrEqual(r.kpis.activeUsers)
  })

  it('carries the §A month-over-month delta the client used to re-derive', async () => {
    const r = (await regionalHandler(
      ev(adminA(), 'month=2026-07'),
    )) as unknown as RegionalResp
    expect(r.kpis).toHaveProperty('momDeltaPct')
  })
})

describe('GET /reports/region — RBAC scope matrix', () => {
  it('a developer sees only their own subtree (a.sub → dave), not a parent sibling', async () => {
    const r = (await regionalHandler(ev(sess('developer', 'a.sub', regionA), 'month=2026-07'))) as unknown as RegionalResp
    expect(r.kpis.genuineUsd).toBe(30)
  })

  it('a manager sees their whole subtree (a → alice + dave), never another region', async () => {
    const r = (await regionalHandler(ev(sess('manager', 'a', regionA), 'month=2026-07'))) as unknown as RegionalResp
    expect(r.kpis.genuineUsd).toBe(50)
  })

  it('a manager CANNOT widen via ?region= (subtree clamp, param ignored)', async () => {
    const r = (await regionalHandler(ev(sess('manager', 'a', regionA), `month=2026-07&region=${regionB}`))) as unknown as RegionalResp
    expect(r.kpis.genuineUsd).toBe(50)
  })

  it('a region admin starts on their own region and can open another', async () => {
    const own = (await regionalHandler(ev(adminA(), 'month=2026-07'))) as unknown as RegionalResp
    expect(own.kpis.genuineUsd).toBe(50)
    const other = (await regionalHandler(ev(adminA(), `month=2026-07&region=${regionB}`))) as unknown as RegionalResp
    expect(other.kpis.genuineUsd).toBe(8)
  })

  it('platform-admin gets a picker and can switch to ANY region', async () => {
    const dflt = (await regionalHandler(ev(sess('platform-admin', 'a', regionA, finopsElevatedId), 'month=2026-07'))) as unknown as RegionalResp
    expect(dflt.kpis.genuineUsd).toBe(50)
    expect(dflt.regionOptions.length).toBe(2)
    const other = (await regionalHandler(ev(sess('platform-admin', 'a', regionA, finopsElevatedId), `month=2026-07&region=${regionB}`))) as unknown as RegionalResp
    expect(other.kpis.genuineUsd).toBe(8)
  })

  it('an unknown region uuid → 404 (no silent fallback to all)', async () => {
    await expect(
      regionalHandler(ev(sess('platform-admin', 'a', regionA, finopsElevatedId), 'region=11111111-1111-4111-8111-111111111111')),
    ).rejects.toMatchObject({ statusCode: 404 })
  })

  it('anti-IDOR: a manager drilling a FOREIGN-region `ou` → 403; a region admin may', async () => {
    const r = (await regionalHandler(ev(adminA(), `ou=${unitB}&month=2026-07`))) as unknown as RegionalResp
    expect(r.drill?.ouId).toBe(unitB)
    await expect(
      regionalHandler(ev(sess('manager', 'a', regionA), `ou=${unitB}`)),
    ).rejects.toMatchObject({ statusCode: 403 })
  })

  it('anti-IDOR: a developer cannot drill UP to a parent unit outside their subtree → 403', async () => {
    await expect(
      regionalHandler(ev(sess('developer', 'a.sub', regionA), `ou=${unitA}`)),
    ).rejects.toMatchObject({ statusCode: 403 })
  })

  it('a developer CAN drill their own subtree unit', async () => {
    const r = (await regionalHandler(ev(sess('developer', 'a.sub', regionA), `ou=${unitAsub}&month=2026-07`))) as unknown as RegionalResp
    expect(r.drill?.ouId).toBe(unitAsub)
    expect(r.kpis.genuineUsd).toBe(30)
  })
})

describe('GET /reports/region — the monetised genuine-vs-chargeable pair', () => {
  it('pool-utilisation mode: chargeable = Anthropic only + Copilot "pending" marker', async () => {
    delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    const r = (await regionalHandler(ev(adminA(), 'month=2026-07'))) as unknown as RegionalResp
    expect(r.copilot.mode).toBe('pool-utilisation')
    expect(r.copilot.pending).toBe(true)
    expect(r.kpis.anthropicChargeableUsd).toBe(12)
    expect(r.kpis.chargeableUsd).toBe(12)
    expect(r.kpis.genuineUsd).toBe(50)
  })

  it('chargeback mode: Copilot pooled net folds into chargeable, no pending marker', async () => {
    process.env.NUXT_COPILOT_CHARGEBACK_ENABLED = 'true'
    try {
      const r = (await regionalHandler(ev(adminA(), 'month=2026-07'))) as unknown as RegionalResp
      expect(r.copilot.mode).toBe('chargeback')
      expect(r.copilot.pending).toBe(false)
      expect(r.kpis.chargeableUsd).toBe(132)
    } finally {
      delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    }
  })
})

describe('GET /reports/region — §A dailyMetrics + §B chargeback ranking + MoM', () => {
  it('dailyMetrics is the region §A per-day series, summing to the region headline', async () => {
    const r = (await regionalHandler(ev(adminA(), 'month=2026-07'))) as unknown as RegionalResp
    const byDay = new Map(r.dailyMetrics.map((d) => [d.day, d]))
    expect(byDay.get('2026-07-02')).toMatchObject({ genuineUsd: 20, tokens: 1000, activeUsers: 1 })
    expect(byDay.get('2026-07-10')).toMatchObject({ genuineUsd: 30, tokens: 0, activeUsers: 1 })
    expect(r.dailyMetrics.reduce((a, d) => a + d.genuineUsd, 0)).toBe(50)
    expect(r.dailyMetrics.length).toBe(31)
    expect(byDay.get('2026-07-01')).toMatchObject({ genuineUsd: 0, tokens: 0, activeUsers: 0 })
    expect(byDay.get('2026-07-31')).toMatchObject({ genuineUsd: 0, tokens: 0, activeUsers: 0 })
  })

  it('chargebackByCostCentre ranks the §B charge per cost-owning unit (gated on chargeback mode)', async () => {
    delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    const pool = (await regionalHandler(ev(adminA(), 'month=2026-07'))) as unknown as RegionalResp
    const poolA = pool.chargebackByCostCentre.find((c) => c.label === 'a')
    expect(poolA).toBeDefined()
    expect(poolA!.value).toBe(12)

    process.env.NUXT_COPILOT_CHARGEBACK_ENABLED = 'true'
    try {
      const cb = (await regionalHandler(ev(adminA(), 'month=2026-07'))) as unknown as RegionalResp
      const cbA = cb.chargebackByCostCentre.find((c) => c.label === 'a')
      expect(cbA!.value).toBe(132)
      expect(cb.chargebackByCostCentre.reduce((a, c) => a + c.value, 0)).toBe(cb.kpis.chargeableUsd)
    } finally {
      delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    }
  })

  it('chargeMomDeltaPct is withheld for the in-progress month + range mode (§B accrues intra-month)', async () => {
    delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    const currentMonth = new Date().toISOString().slice(0, 7)
    const cur = (await regionalHandler(ev(adminA(), `month=${currentMonth}`))) as unknown as RegionalResp
    expect(cur.kpis.chargeMomDeltaPct).toBeNull()
    const range = (await regionalHandler(ev(adminA(), 'from=2026-07-01&to=2026-07-31'))) as unknown as RegionalResp
    expect(range.kpis.chargeMomDeltaPct).toBeNull()
  })
})

describe('GET /reports/region — §B chargeback bill-lane cards (Anthropic per-teammate, scope-clamped)', () => {
  it('KPI billed figures are the ANTHROPIC per-teammate bill, scope-clamped to the region', async () => {
    delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    const r = (await regionalHandler(ev(adminA(), 'month=2026-07'))) as unknown as RegionalResp
    expect(r.kpis.billedTeammates).toBe(1)
    expect(r.kpis.billedTokens).toBe(1000)
    expect(r.kpis.avgChargePerBilledUser).toBe(12)
  })

  it('the billed figures are FINANCE-scope-clamped — region B (no Anthropic bill) reports zero', async () => {
    const r = (await regionalHandler(ev(sess('platform-admin', 'a', regionA, finopsElevatedId), `month=2026-07&region=${regionB}`))) as unknown as RegionalResp
    expect(r.kpis.billedTeammates).toBe(0)
    expect(r.kpis.billedTokens).toBe(0)
    expect(r.kpis.avgChargePerBilledUser).toBe(0)
    expect(r.chargeDaily.reduce((a, d) => a + d.chargeUsd, 0)).toBe(0)
  })

  it('chargebackProviderSplit is Anthropic vs Copilot pooled, GATED on copilotChargeback', async () => {
    delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    const pool = (await regionalHandler(ev(adminA(), 'month=2026-07'))) as unknown as RegionalResp
    expect(pool.chargebackProviderSplit.anthropicUsd).toBe(12)
    expect(pool.chargebackProviderSplit.copilotUsd).toBeNull()
    expect(pool.chargebackProviderSplit.anthropicUsd).toBe(pool.kpis.chargeableUsd)

    process.env.NUXT_COPILOT_CHARGEBACK_ENABLED = 'true'
    try {
      const cb = (await regionalHandler(ev(adminA(), 'month=2026-07'))) as unknown as RegionalResp
      expect(cb.chargebackProviderSplit.copilotUsd).toBe(120)
      expect(cb.chargebackProviderSplit.anthropicUsd + (cb.chargebackProviderSplit.copilotUsd ?? 0)).toBe(
        cb.kpis.chargeableUsd,
      )
    } finally {
      delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    }
  })

  it('chargeDaily is the §B ANTHROPIC per-DAY series (day-grained, zero-filled, Copilot absent)', async () => {
    const r = (await regionalHandler(ev(adminA(), 'month=2026-07'))) as unknown as RegionalResp
    const byDay = new Map(r.chargeDaily.map((d) => [d.day, d.chargeUsd]))
    expect(byDay.get('2026-07-01')).toBe(12)
    expect(r.chargeDaily.length).toBe(31)
    expect(r.chargeDaily.reduce((a, d) => a + d.chargeUsd, 0)).toBe(12)
  })

  it('trend.chargeSeries + seasonality.chargeDow carry the §B bill lane (day / day-of-week)', async () => {
    const tr = (await regionalTrendHandler(ev(adminA(), 'month=2026-07'))) as unknown as TrendResp
    expect(new Map(tr.chargeSeries.map((d) => [d.day, d.chargeUsd])).get('2026-07-01')).toBe(12)
    expect(tr.chargeSeries.reduce((a, d) => a + d.chargeUsd, 0)).toBe(12)

    const se = (await regionalSeasonalityHandler(ev(adminA(), 'month=2026-07'))) as unknown as SeasonalityResp
    expect(se.chargeDow.length).toBe(7)
    expect(se.chargeDow.reduce((a, b) => a + b.chargeUsd, 0)).toBe(12)
    expect(se.chargeDow.find((b) => b.dow === isoDow0('2026-07-01'))!.chargeUsd).toBe(12)
  })
})

describe('GET /reports/region/drivers — sum-back = headline (every axis)', () => {
  const axes = ['practice', 'teammate', 'model', 'project'] as const
  for (const axis of axes) {
    it(`axis=${axis}: Σ rows = headline = genuine, with the NULL bucket present`, async () => {
      const d = (await driversHandler(ev(adminA(), `month=2026-07&axis=${axis}`))) as unknown as DriversResp
      const sum = d.rows.reduce((a, r) => a + r.usd, 0)
      expect(sum).toBeCloseTo(d.headlineUsd, 6)
      expect(d.headlineUsd).toBe(50)
      const shareSum = d.rows.reduce((a, r) => a + r.sharePct, 0)
      expect(shareSum).toBeCloseTo(1, 6)
    })
  }

  it('the model axis REASON-TYPES the Copilot-gap remainder — no untyped bucket left', async () => {
    const d = (await driversHandler(ev(adminA(), 'month=2026-07&axis=model'))) as unknown as DriversResp
    const gap = d.rows.find((r) => r.gap_reason === 'provider-day-grain')
    expect(gap).toBeDefined()
    expect(gap!.usd).toBe(30)
    expect(gap!.key).toBe(`${UNATTRIBUTED_MODEL_KEY}:provider-day-grain`)
    expect(gap!.label).toBe(MODEL_GAP_REASON_LABELS['provider-day-grain'])
    expect(d.rows.some((r) => r.key === UNATTRIBUTED_MODEL_KEY)).toBe(false)
    expect(d.rows.some((r) => r.label === UNATTRIBUTED_MODEL_LABEL)).toBe(false)
  })

  it('a pure-Copilot teammate row is `pooled-usage`; a Claude teammate is `indicative`', async () => {
    const d = (await driversHandler(ev(adminA(), 'month=2026-07&axis=teammate'))) as unknown as DriversResp
    const daveRow = d.rows.find((r) => r.label === 'dave@a.test')
    const aliceRow = d.rows.find((r) => r.label === 'alice@a.test')
    expect(daveRow!.spendClass).toBe('pooled-usage')
    expect(aliceRow!.spendClass).toBe('indicative')
  })
})

describe('GET /reports/region/drivers — range mode windows the FULL range (not one month)', () => {
  const RANGE = 'from=2026-06-01&to=2026-07-31'

  it('teammate drivers sum over June + July (80), NOT a single month', async () => {
    const d = (await driversHandler(ev(adminA(), `${RANGE}&axis=teammate`))) as unknown as DriversResp
    expect(d.headlineUsd).toBe(80)
    const byName = new Map(d.rows.map((r) => [r.label, r.usd]))
    expect(byName.get('alice@a.test')).toBe(35)
    expect(byName.get('dave@a.test')).toBe(45)
    expect(d.rows.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(80, 6)
  })

  it('the drivers CSV export windows the SAME range — byte-identical to the screen figures', async () => {
    const json = (await driversHandler(ev(adminA(), `${RANGE}&axis=teammate`))) as unknown as DriversResp
    const csv = (await exportHandler(ev(adminA(), `scope=region&report=drivers&axis=teammate&${RANGE}`))) as unknown as string
    const lines = csv.trim().split('\n')
    expect(lines[1]).toBe('driver,spend_usd,share_pct,spend_class,otel_emitted_usd,api_reconciled_usd,provider_usage_usd,surface_mix,wbs_code,project_type')
    const csvByLabel = new Map<string, { usd: number; share: number }>()
    for (const line of lines.slice(2)) {
      const [label, usd, share] = line.split(',')
      csvByLabel.set(label!, { usd: Number(usd), share: Number(share) })
    }
    for (const row of json.rows) {
      const c = csvByLabel.get(row.label)
      expect(c).toBeDefined()
      expect(c!.usd).toBe(Number(row.usd.toFixed(2)))
      expect(c!.share).toBe(Number((row.sharePct * 100).toFixed(1)))
    }
  })
})

describe('GET /reports/region — month-boundary invariance', () => {
  it('Σ per-month (June + July) = the unbounded total over the range', async () => {
    const june = (await regionalHandler(ev(adminA(), 'month=2026-06'))) as unknown as RegionalResp
    const july = (await regionalHandler(ev(adminA(), 'month=2026-07'))) as unknown as RegionalResp
    expect(june.kpis.genuineUsd).toBe(30)
    expect(july.kpis.genuineUsd).toBe(50)
    const [{ total }] = await t.client<{ total: string }[]>`
      SELECT COALESCE(SUM(cost_usd), 0)::text AS total FROM v_complete_usage
      WHERE region_id = ${regionA}::uuid
        AND ts_event >= '2026-06-01T00:00:00Z'::timestamptz
        AND ts_event <  '2026-08-01T00:00:00Z'::timestamptz`
    expect(june.kpis.genuineUsd + july.kpis.genuineUsd).toBe(Number(total))
    expect(Number(total)).toBe(80)
  })
})

interface MetaResp {
  scopes: string[]
  defaultScope: string | null
  region: { landing: 'all-regions' | 'own-region' | null; allRegions: boolean }
  monthFloors: { usage: string | null; bill: string | null; reconciliation: string | null; overall: string }
  copilotMode: string
}

describe('GET /reports/meta — granted scopes + floors + copilot mode', () => {
  it('the floor moves for EVERY table the usage arms can start from', async () => {
    const floor = async () =>
      ((await metaHandler(ev(adminA()))) as unknown as MetaResp).monthFloors.usage
    const original = await floor()
    try {
      await t.client`INSERT INTO actual_spend (teammate_id, date, tool, cost_usd, input_tokens, output_tokens, source, pulled_at)
                     VALUES (${dave}::uuid, DATE '2003-01-15', 'claude-code', 0, 0, 0, 'anthropic', now())`
      expect(await floor(), 'the floor must follow actual_spend').toBe('2003-01')

      await t.client`INSERT INTO unaccounted_usage (teammate_id, day, tool, cost_usd)
                     VALUES (${dave}::uuid, DATE '2002-01-15', 'claude-code', 0)`
      expect(await floor(), 'the floor must follow unaccounted_usage').toBe('2002-01')

      const [anyInst] = await t.client<{ id: string }[]>`SELECT instance_id::text AS id FROM instance_attestation LIMIT 1`
      await t.client`INSERT INTO attribution_record
          (instance_id, teammate_id, region_id, org_unit_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
        VALUES (${anyInst!.id}::uuid, ${dave}::uuid, ${regionA}::uuid, ${unitA}::uuid, 'claude-code', 'claude-sonnet-4-6', 'input', 0, 0, 'tier-1', 'estimated', '2001-01-15T00:00:00Z'::timestamptz, 'floor-probe')`
      expect(await floor(), 'the floor must follow attribution_record').toBe('2001-01')
    } finally {
      await t.client`DELETE FROM attribution_record WHERE claude_session_id = 'floor-probe'`
      await t.client`DELETE FROM unaccounted_usage WHERE day = DATE '2002-01-15'`
      await t.client`DELETE FROM actual_spend WHERE date = DATE '2003-01-15'`
    }
    expect(await floor(), 'the fixture is restored for the cases after this one').toBe(original)
  })

  it('survives an EMPTY source table — LEAST ignores NULLs in Postgres', async () => {
    const [empties] = await t.client<{ n: number }[]>`
      SELECT (SELECT count(*) FROM provider_usage_fact WHERE 1=0)::int
           + (CASE WHEN NOT EXISTS (SELECT 1 FROM provider_usage_fact) THEN 1 ELSE 0 END)
           + (CASE WHEN NOT EXISTS (SELECT 1 FROM reconciliation_record) THEN 1 ELSE 0 END)
           + (CASE WHEN NOT EXISTS (SELECT 1 FROM unaccounted_usage) THEN 1 ELSE 0 END) AS n
    `
    expect(empties!.n, 'this fixture must leave at least one source empty, or the case is vacuous').toBeGreaterThan(0)

    const [floor] = await t.client<{ f: string | null }[]>`SELECT month_floor AS f FROM v_usage_month_floor`
    expect(floor?.f, 'an empty source must not blank the floor').not.toBeNull()

    const m = (await metaHandler(ev(adminA()))) as unknown as MetaResp
    expect(m.monthFloors.usage).toBe(floor!.f)
  })

  it('the usage floor is never LATER than the view it replaced', async () => {
    const m = (await metaHandler(ev(adminA()))) as unknown as MetaResp
    const [row] = await t.client<{ view_floor: string | null }[]>`
      SELECT to_char(MIN(ts_event), 'YYYY-MM') AS view_floor FROM v_complete_usage
    `
    const viewFloor = row?.view_floor ?? null
    expect(viewFloor, 'an empty reference lane would make this vacuous').not.toBeNull()
    expect(m.monthFloors.usage).not.toBeNull()
    expect(
      m.monthFloors.usage! <= viewFloor!,
      `floor ${m.monthFloors.usage} must be <= the view's ${viewFloor} — later would hide data`,
    ).toBe(true)
  })

  it('a developer (no CC ownership) is granted ONLY the region scope, landing on their own region', async () => {
    const m = (await metaHandler(ev(sess('developer', 'a.sub', regionA, dave)))) as unknown as MetaResp
    expect(m.scopes).toEqual(['region'])
    expect(m.defaultScope).toBe('region')
    expect(m.region).toEqual({ landing: 'own-region', allRegions: false })
  })

  it('a region admin is granted region + cost-centre (NOT finance), every region included, starting on their own', async () => {
    const m = (await metaHandler(ev(adminA()))) as unknown as MetaResp
    expect(m.scopes).toEqual(expect.arrayContaining(['region', 'cost-centre']))
    expect(m.scopes).not.toContain('finance')
    expect(m.scopes).not.toContain('across')
    expect(m.scopes).not.toContain('regional')
    expect(m.region).toEqual({ landing: 'own-region', allRegions: true })
  })

  it('platform-admin is granted every scope; floors span the lanes; copilot defaults to pool-utilisation', async () => {
    delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    const m = (await metaHandler(ev(sess('platform-admin', 'a', regionA, finopsElevatedId)))) as unknown as MetaResp
    expect(m.scopes).toEqual(['region', 'cost-centre', 'finance'])
    expect(m.defaultScope).toBe('region')
    expect(m.region).toEqual({ landing: 'all-regions', allRegions: true })
    expect(m).not.toHaveProperty('defaultRegionId')
    expect(m.monthFloors.usage).toBe('2026-06')
    expect(m.monthFloors.overall).toBe('2026-06')
    expect(m.copilotMode).toBe('pool-utilisation')
  })
})

describe('GET /reports/export — byte-identical to the screen figures', () => {
  it('the drivers CSV rows carry the SAME spend + share as the JSON endpoint', async () => {
    const json = (await driversHandler(ev(adminA(), 'month=2026-07&axis=teammate'))) as unknown as DriversResp
    const csv = (await exportHandler(ev(adminA(), 'scope=region&report=drivers&axis=teammate&month=2026-07'))) as unknown as string
    expect(typeof csv).toBe('string')
    const lines = csv.trim().split('\n')
    expect(lines[0]).toMatch(/^# tokenscope regional drivers/)
    expect(lines[1]).toBe('driver,spend_usd,share_pct,spend_class,otel_emitted_usd,api_reconciled_usd,provider_usage_usd,surface_mix,wbs_code,project_type')
    const csvByLabel = new Map<string, { usd: number; share: number; klass: string }>()
    for (const line of lines.slice(2)) {
      const [label, usd, share, klass] = line.split(',')
      csvByLabel.set(label!, { usd: Number(usd), share: Number(share), klass: klass! })
    }
    for (const row of json.rows) {
      const c = csvByLabel.get(row.label)
      expect(c).toBeDefined()
      expect(c!.usd).toBe(Number(row.usd.toFixed(2)))
      expect(c!.share).toBe(Number((row.sharePct * 100).toFixed(1)))
      expect(c!.klass).toBe(row.spendClass)
    }
    expect(csv).toContain('dave@a.test,30.00,60.0,pooled-usage')
    expect(csv).toContain('alice@a.test,20.00,40.0,indicative')
  })
})

describe('GET /reports/export — the teammate-axis driver export is complete + audited', () => {
  const N = 105
  let capRegionId = ''
  let capUnitId = ''

  beforeAll(async () => {
    const [r] = await t.client<{ id: string }[]>`
      INSERT INTO region (code, display_name) VALUES ('cap-rg', 'Cap Region') RETURNING id::text AS id`
    capRegionId = r!.id
    const [u] = await t.client<{ id: string }[]>`
      INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${capRegionId}::uuid, 'caproot'::ltree, 'caproot', 'Cap Root', 'bu', true)
      RETURNING id::text AS id`
    capUnitId = u!.id
    await t.client`
      INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      SELECT 'oid-cap-' || i, 'cap' || lpad(i::text, 3, '0') || '@cap.test',
             'cap' || lpad(i::text, 3, '0') || '@cap.test', ${capRegionId}::uuid, ${capUnitId}::uuid, true
      FROM generate_series(0, ${N - 1}) AS i`
    await t.client`
      INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
      SELECT gen_random_uuid(), 'p-' || t.id, t.id, 'claude-code', ${capRegionId}::uuid, ${capUnitId}::uuid, 'h', 'P'
      FROM teammate t WHERE t.region_id = ${capRegionId}::uuid`
    await t.client`
      INSERT INTO attribution_record (instance_id, teammate_id, region_id, org_unit_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event)
      SELECT ia.instance_id, ia.teammate_id, ${capRegionId}::uuid, ${capUnitId}::uuid, 'claude-code', 'claude-sonnet-4-6', 'input', 100, 1.00, 'tier-1', 'estimated', '2026-07-15T00:00:00Z'::timestamptz
      FROM instance_attestation ia WHERE ia.region_id = ${capRegionId}::uuid`
    await rebuildUsageRollup(t.db)
  }, 60_000)

  it(`exports every one of the ${N} teammates — one row each, no synthetic tail`, async () => {
    const json = (await driversHandler(ev(sess('admin', 'caproot', capRegionId), 'month=2026-07&axis=teammate'))) as unknown as DriversResp & {
      people: { total: number; totalUsd: number }
    }
    expect(json.rows.length).toBe(25)
    expect(json.people.total).toBe(N)

    const csv = (await exportHandler(
      ev(sess('admin', 'caproot', capRegionId), 'scope=region&report=drivers&axis=teammate&month=2026-07'),
    )) as unknown as string
    const lines = csv.trim().split('\n')
    const dataRows = lines.slice(2)
    expect(dataRows.length).toBe(N)
    expect(csv).not.toContain('all other')

    const csvTotal = dataRows.reduce((a, line) => a + Number(line.split(',')[1]), 0)
    expect(csvTotal).toBeCloseTo(json.headlineUsd, 2)
    expect(csvTotal).toBeCloseTo(json.people.totalUsd, 2)
    expect(csvTotal).toBeCloseTo(N * 1.0, 2)
  })

  it('records EXACTLY ONE audit_event PER export call (no names in the payload)', async () => {
    const [{ n: before }] = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM audit_event
      WHERE event_type = 'report-export-teammate-axis' AND (payload->>'rowCount')::int = ${N}`
    await exportHandler(ev(sess('admin', 'caproot', capRegionId), 'scope=region&report=drivers&axis=teammate&month=2026-07'))
    const rows = await t.client<{ payload: Record<string, unknown> }[]>`
      SELECT payload FROM audit_event
      WHERE event_type = 'report-export-teammate-axis' AND (payload->>'rowCount')::int = ${N}
      ORDER BY ts_recorded DESC LIMIT 1`
    const [{ n: after }] = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM audit_event
      WHERE event_type = 'report-export-teammate-axis' AND (payload->>'rowCount')::int = ${N}`
    expect(Number(after)).toBe(Number(before) + 1)
    const payload = rows[0]!.payload
    expect(payload).toMatchObject({
      scope: 'region',
      width: 'region',
      report: 'drivers',
      axis: 'teammate',
      rowCount: N,
    })
    expect(JSON.stringify(payload)).not.toContain('@cap.test')
  })

  it('a non-teammate axis writes NO audit_event — there is no teammate grain to record', async () => {
    await exportHandler(
      ev(sess('admin', 'caproot', capRegionId), 'scope=region&report=drivers&axis=model&month=2026-07'),
    )
    const rows = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM audit_event
      WHERE event_type = 'report-export-teammate-axis' AND payload->>'axis' = 'model'`
    expect(Number(rows[0]!.n)).toBe(0)
  })

  const finops = () => sess('platform-admin', 'caproot', capRegionId, finopsElevatedId)

  it('audits the WHOLE-COMPANY teammate export, with the width that names the population', async () => {
    const [{ n: before }] = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM audit_event
      WHERE event_type = 'report-export-teammate-axis' AND payload->>'width' = 'all-regions'`
    await exportHandler(
      ev(finops(), 'scope=region&region=all&report=drivers&axis=teammate&month=2026-07'),
    )
    const [{ n: after }] = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM audit_event
      WHERE event_type = 'report-export-teammate-axis' AND payload->>'width' = 'all-regions'`
    expect(Number(after)).toBe(Number(before) + 1)

    const [row] = await t.client<{ payload: Record<string, unknown> }[]>`
      SELECT payload FROM audit_event
      WHERE event_type = 'report-export-teammate-axis' AND payload->>'width' = 'all-regions'
      ORDER BY ts_recorded DESC LIMIT 1`
    expect(row!.payload).toMatchObject({
      scope: 'region',
      width: 'all-regions',
      report: 'drivers',
      axis: 'teammate',
    })
    expect(JSON.stringify(row!.payload)).not.toContain('@cap.test')
  })

  const ANTHROPIC_N = 60
  const GITHUB_N = 45
  beforeAll(async () => {
    await t.client`
      INSERT INTO provider_usage_fact
        (source, provider, teammate_id, actor_ref, date, tool, model, cost_type, cost_usd,
         region_id, org_unit_id, cost_owning_unit_id)
      SELECT 'src-anthropic', 'anthropic', t.id, 'a@x.test', '2026-08-05'::date, 'claude-code',
             'claude-opus-5', 'tokens', 2.00, ${capRegionId}::uuid, ${capUnitId}::uuid, ${capUnitId}::uuid
      FROM teammate t WHERE t.region_id = ${capRegionId}::uuid
      ORDER BY t.email LIMIT ${ANTHROPIC_N}`
    await t.client`
      INSERT INTO provider_usage_fact
        (source, provider, teammate_id, actor_ref, date, tool, model, cost_type, cost_usd,
         region_id, org_unit_id, cost_owning_unit_id)
      SELECT 'src-github', 'github', t.id, 'g@x.test', '2026-08-05'::date, 'copilot-cli',
             NULL, 'tokens', 3.00, ${capRegionId}::uuid, ${capUnitId}::uuid, ${capUnitId}::uuid
      FROM teammate t WHERE t.region_id = ${capRegionId}::uuid
      ORDER BY t.email OFFSET ${ANTHROPIC_N} LIMIT ${GITHUB_N}`
  }, 60_000)

  it.each(['', 'region=all&'] as const)(
    'names EVERY teammate across the ranking AND both disjoint arms (%s)',
    async (widthParam) => {
      const csv = (await exportHandler(
        ev(finops(), `scope=region&${widthParam}report=drivers&axis=teammate&lane=chargeback&month=2026-08`),
      )) as unknown as string
      const lines = csv.trim().split('\n')

      expect(lines.some((l) => l.startsWith('anthropic,billed,'))).toBe(true)
      expect(lines.some((l) => l.startsWith('github,consumption,'))).toBe(true)

      const names = new Set<string>()
      for (const line of lines) {
        for (const cell of line.split(',')) {
          if (cell.endsWith('@cap.test')) names.add(cell)
        }
      }
      expect(names.size).toBe(ANTHROPIC_N + GITHUB_N)
      expect(csv).not.toContain('all other')

      const armLines = lines.filter((l) => /^(anthropic|github),/.test(l))
      const byArm = new Map<string, { declared: number; sum: number }>()
      for (const l of armLines) {
        const c = l.split(',')
        const key = `${c[0]},${c[1]}`
        const acc = byArm.get(key) ?? { declared: Number(c[4]), sum: 0 }
        acc.sum += Number(c[6] || 0)
        byArm.set(key, acc)
      }
      for (const [, v] of byArm) expect(v.sum).toBeCloseTo(v.declared, 2)
    },
  )
})

describe('fetchRegionalExceptions — a velocity signal carries its own drill facts', () => {
  let spiker = ''
  let shadow = ''
  let unitSignals = ''

  beforeAll(async () => {
    await t.client`INSERT INTO org_unit (region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${regionA}::uuid, ${unitA}::uuid, 'a.signals'::ltree, 'a-signals', 'a-signals', 'team', false)`
    const [u] = await t.client<{ id: string }[]>`
      SELECT id::text AS id FROM org_unit WHERE region_id=${regionA}::uuid AND code='a-signals'`
    unitSignals = u!.id

    const mk = async (email: string, provisional: boolean) => {
      await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active, provisional)
        VALUES ('oid-'||${email}, ${email}, ${email}, ${regionA}::uuid, ${unitSignals}::uuid, true, ${provisional})`
      const [r] = await t.client<{ id: string }[]>`
        SELECT id::text AS id FROM teammate WHERE entra_oid = 'oid-'||${email}`
      await t.client`INSERT INTO instance_attestation
          (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
        VALUES (gen_random_uuid(), 'p-'||${email}, ${r!.id}::uuid, 'claude-code',
                ${regionA}::uuid, ${unitSignals}::uuid, 'h', 'P')`
      return r!.id
    }
    spiker = await mk('spiker@a.test', false)
    shadow = await mk('victim@a.test', true)

    const spend = async (tm: string, weeksAgo: number, cost: number) => {
      const [i] = await t.client<{ id: string }[]>`
        SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${tm}::uuid LIMIT 1`
      await t.client`INSERT INTO attribution_record
          (instance_id, teammate_id, region_id, org_unit_id, tool, model, token_type, tokens,
           cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
        VALUES (${i!.id}::uuid, ${tm}::uuid, ${regionA}::uuid, ${unitSignals}::uuid,
                'claude-code', 'claude-sonnet-4-6', 'input', 1000, ${cost}, 'tier-1', 'estimated',
                date_trunc('week', NOW()) - (${weeksAgo}::text || ' weeks')::interval + INTERVAL '1 hour',
                ${'sig-' + tm + weeksAgo})`
    }
    for (const tm of [spiker, shadow]) {
      for (const w of [1, 2, 3]) await spend(tm, w, 10)
      await spend(tm, 0, 100)
    }
    await rebuildUsageRollup(t.db)
  })

  const exceptions = async () => {
    const scope = await resolveRegionalScope(
      t.db,
      { role: 'platform-admin', regionId: regionA },
      { region: regionA },
      { crossRegion: true },
    )
    const [{ db_now }] = await t.client<{ db_now: string }[]>`SELECT now()::text AS db_now`
    return fetchRegionalExceptions(t.db, scope, 0.25, new Date(db_now))
  }

  it('a confirmed spiker is flagged and states BOTH facts as booleans', async () => {
    const rows = await exceptions()
    const r = rows.find((x) => x.name === 'spiker@a.test')
    expect(r, 'the confirmed spiker is not on the strip').toBeTruthy()
    expect(r!.deltaPct).toBeGreaterThan(0.25)
    expect(typeof r!.isActive).toBe('boolean')
    expect(typeof r!.isProvisional).toBe('boolean')
    expect(r!.isActive).toBe(true)
    expect(r!.isProvisional).toBe(false)
  })

  it('a PROVISIONAL shadow is still flagged, and says so', async () => {
    const rows = await exceptions()
    const r = rows.find((x) => x.name === 'victim@a.test')
    expect(r, 'the shadow spiker was dropped from the strip').toBeTruthy()
    expect(r!.isProvisional).toBe(true)
    expect(r!.isActive).toBe(true)
    expect(r!.teammateId).toBe(shadow)
  })

  it('a DEACTIVATED spiker is flagged and reports isActive false', async () => {
    await t.client`UPDATE teammate SET is_active = false WHERE entra_oid = 'oid-spiker@a.test'`
    try {
      const r = (await exceptions()).find((x) => x.name === 'spiker@a.test')
      expect(r).toBeTruthy()
      expect(r!.isActive).toBe(false)
      expect(r!.isProvisional).toBe(false)
    } finally {
      await t.client`UPDATE teammate SET is_active = true WHERE entra_oid = 'oid-spiker@a.test'`
    }
  })
})
