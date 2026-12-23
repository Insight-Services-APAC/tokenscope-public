// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { injectTestSession } from '../../helpers/auth'
import { grantReportAccess } from '../helpers/report-access'
import type { Session } from '../../../server/utils/auth'
import acrossHandler from '../../../server/api/v1/reports/region/index.get'
import acrossDriversHandler from '../../../server/api/v1/reports/region/drivers.get'
import acrossTrendHandler from '../../../server/api/v1/reports/region/trend.get'
import acrossSeasonalityHandler from '../../../server/api/v1/reports/region/seasonality.get'
import exportHandler from '../../../server/api/v1/reports/export.get'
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
// why(rbac): a dedicated teammate for platform-admin; grants are keyed on teammate id, and the shared sess() sentinel also backs this file's 403 cases.
let acrossElevatedId = ''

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
  return e as unknown as Parameters<typeof acrossHandler>[0]
}
const evAll = (session: Session, query = '') =>
  ev(session, query ? `${query}&region=all` : 'region=all')

const sess = (role: string, orgPath: string, regionId: string, teammateId = '00000000-0000-0000-0000-000000000009'): Session =>
  ({ teammateId, email: 'x@x.test', displayName: 'X', role, regionId, orgPath, issuedAt: new Date().toISOString() } as unknown as Session)

const gfo = () => sess('platform-admin', 'a', regionA, acrossElevatedId)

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
  const regionC = await mkRegion('rc', 'Region C')
  const regionD = await mkRegion('rd', 'Region D')

  const mkUnit = async (region: string, path: string, code: string, costOwning: boolean, type = 'bu') => {
    await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${region}::uuid, ${path}::ltree, ${code}, ${code}, ${type}, ${costOwning})`
    const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE region_id=${region}::uuid AND code=${code}`
    return r!.id
  }
  unitA = await mkUnit(regionA, 'a', 'a', true)
  unitAsub = await mkUnit(regionA, 'a.sub', 'a-sub', false, 'team')
  unitB = await mkUnit(regionB, 'b', 'b', true)
  const unitC = await mkUnit(regionC, 'c', 'c', true)
  const unitD = await mkUnit(regionD, 'd', 'd', true)

  const mkTeammate = async (region: string, unit: string, email: string) => {
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      VALUES ('oid-'||${email}, ${email}, ${email}, ${region}::uuid, ${unit}::uuid, true)`
    const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${email}`
    return r!.id
  }
  await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, is_active)
    VALUES ('00000000-0000-0000-0000-000000000009'::uuid, 'oid-default-caller', 'caller@a.test', 'Caller',
            ${regionA}::uuid, ${unitA}::uuid, true)`
  alice = await mkTeammate(regionA, unitA, 'alice@a.test')
  dave = await mkTeammate(regionA, unitAsub, 'dave@a.test')
  const bob = await mkTeammate(regionB, unitB, 'bob@b.test')
  const ework = await mkTeammate(regionD, unitD, 'ework@d.test')

  const mkInstance = async (teammateId: string, region: string, unit: string) => {
    await t.client`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
      VALUES (gen_random_uuid(), 'p', ${teammateId}::uuid, 'claude-code', ${region}::uuid, ${unit}::uuid, 'h', 'P')`
    const [r] = await t.client<{ id: string }[]>`SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${teammateId}::uuid ORDER BY instance_id LIMIT 1`
    return r!.id
  }
  const aliceInst = await mkInstance(alice, regionA, unitA)
  const bobInst = await mkInstance(bob, regionB, unitB)

  const ar = async (inst: string, tm: string, region: string, unit: string, model: string, cost: number, day: string) => {
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES (${inst}::uuid, ${tm}::uuid, ${region}::uuid, ${unit}::uuid, NULL::uuid, 'claude-code', ${model}, 'input', 1000, ${cost}, 'tier-1', 'estimated', ${day}::timestamptz, ${'conv-' + tm + day})`
  }
  await ar(aliceInst, alice, regionA, unitA, 'claude-sonnet-4-6', 10, '2026-06-01T00:00:00Z')
  await ar(aliceInst, alice, regionA, unitA, 'claude-opus-4-6', 5, '2026-06-01T00:00:00Z')
  await ar(aliceInst, alice, regionA, unitA, 'claude-sonnet-4-6', 20, '2026-07-02T00:00:00Z')
  await ar(bobInst, bob, regionB, unitB, 'claude-sonnet-4-6', 8, '2026-07-02T00:00:00Z')

  await t.client`INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
    VALUES ('PROJ-X', 'hash-x', 'Project X', 'billable', ${regionA}::uuid, ${unitA}::uuid)`
  await t.client`UPDATE attribution_record
    SET project_id = (SELECT id FROM project WHERE code='PROJ-X')
    WHERE claude_session_id = ${'conv-' + alice + '2026-07-02T00:00:00Z'}`

  await t.client`INSERT INTO audit_event (event_type, actor_system, payload) VALUES ('seed', 'test', '{}'::jsonb)`
  const [{ id: auditId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM audit_event ORDER BY ts_recorded DESC LIMIT 1`
  await t.client`INSERT INTO allocation (scope_type, scope_id, budget_usd, effective, allocation_kind, audit_event_id)
    VALUES ('project', (SELECT id FROM project WHERE code='PROJ-X'), 40.00,
            tstzrange('2020-01-01', NULL, '[)'), 'baseline', ${auditId}::uuid)`

  const uu = async (day: string, cost: number) => {
    await t.client`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source, model_gap_reason)
      VALUES (${dave}::uuid, ${regionA}::uuid, ${unitAsub}::uuid, ${day}::date, 'copilot-cli', ${cost}, 0, 'api-reconciled', 'provider-day-grain')`
  }
  await uu('2026-06-01', 15)
  await uu('2026-07-10', 30)

  await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${alice}::uuid, '2026-07-01'::date, 'claude-code', 500, 500, 12, 'anthropic-analytics-api', false)`
  await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${alice}::uuid, '2026-06-10'::date, 'claude-code', 400, 400, 8, 'anthropic-analytics-api', false)`
  await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${alice}::uuid, '2026-05-12'::date, 'claude-code', 200, 200, 4, 'anthropic-analytics-api', false)`
  await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${ework}::uuid, '2026-08-05'::date, 'claude-code', 200, 200, 25, 'anthropic-analytics-api', false)`

  await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, role, is_active)
    VALUES ('oid-finops-elevated', 'finops-elevated@a.test', 'Finops Elevated', ${regionA}::uuid, ${unitA}::uuid, 'platform-admin', true)`
  ;[{ id: acrossElevatedId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email='finops-elevated@a.test'`
  await grantReportAccess(t.client, acrossElevatedId)

  await t.client`INSERT INTO provider_enterprise (provider, external_id, display_name)
    VALUES ('github', 'ent-x', 'Enterprise X')`
  const [{ id: entId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM provider_enterprise WHERE external_id='ent-x'`
  await t.client`INSERT INTO copilot_pool_bill (month, provider_enterprise_id, provider_org_id, cost_owning_unit_id, seats, license_net_usd, overage_net_usd, included_allowance_usd, usage_gross_usd)
    VALUES ('2026-07-01'::date, ${entId}::uuid, NULL, ${unitA}::uuid, 5, 100, 20, 80, 90)`

  const regionE = await mkRegion('re', 'Region E')
  const unitE = await mkUnit(regionE, 'e', 'e', true)
  const mkSpender = async (email: string) => {
    const tm = await mkTeammate(regionE, unitE, email)
    return { tm, inst: await mkInstance(tm, regionE, unitE) }
  }
  const p1 = await mkSpender('p1@e.test')
  const p2 = await mkSpender('p2@e.test')
  const p3 = await mkTeammate(regionE, unitE, 'p3@e.test')
  const p4 = await mkSpender('p4@e.test')
  await ar(p1.inst, p1.tm, regionE, unitE, 'claude-sonnet-4-6', 10, '2026-03-05T00:00:00Z')
  await ar(p2.inst, p2.tm, regionE, unitE, 'claude-sonnet-4-6', 30, '2026-03-05T00:00:00Z')
  await ar(p1.inst, p1.tm, regionE, unitE, 'claude-sonnet-4-6', 20, '2026-04-20T00:00:00Z')
  await ar(p2.inst, p2.tm, regionE, unitE, 'claude-sonnet-4-6', 60, '2026-04-20T00:00:00Z')
  await t.client`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source)
    VALUES (${p3}::uuid, ${regionE}::uuid, ${unitE}::uuid, '2026-04-20'::date, 'copilot-cli', 40, 0, 'api-reconciled')`
  await ar(p4.inst, p4.tm, regionE, unitE, 'claude-sonnet-4-6', 0, '2026-04-20T00:00:00Z')

  for (let rank = 1; rank <= 30; rank++) {
    const cost = (31 - rank) * 10
    const email = `conc${String(rank).padStart(2, '0')}@c.test`
    const tm = await mkTeammate(regionC, unitC, email)
    const inst = await mkInstance(tm, regionC, unitC)
    await ar(inst, tm, regionC, unitC, 'claude-sonnet-4-6', cost, '2026-05-15T00:00:00Z')
  }

  await buildUsageRollup(t.db)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

interface Kpis { genuineUsd: number; chargeableUsd: number; anthropicChargeableUsd: number; tokens: number; activeUsers: number; momDeltaPct: number | null; chargeMomDeltaPct: number | null; avgPerUserUsd: number; billedTeammates: number; billedTokens: number; avgChargePerBilledUser: number }
interface RegionCard { regionId: string | null; displayName: string; genuineUsd: number; chargeableUsd: number; activeUsers: number; avgPerUserUsd: number; sharePct: number }
interface ChargebackRegion { regionId: string | null; label: string; chargeableUsd: number }
interface DailyMetric { day: string; genuineUsd: number; tokens: number; activeUsers: number }
interface ChargeDaily { day: string; chargeUsd: number }
interface ChargeDow { dow: number; chargeUsd: number }
interface AcrossResp {
  meta: { scope: string; month: string; settledThrough?: string; coverage?: { applicable: boolean; denominator: number | null; connected: number; nonConnected: number; stale: boolean } }
  kpis: Kpis
  copilot: { mode: string; pending: boolean; chargeableUsd: number | null }
  chargebackProviderSplit: { anthropicUsd: number; copilotUsd: number | null }
  dailyMetrics: DailyMetric[]
  chargeDaily: ChargeDaily[]
  perPerson: PerPerson
  regionCards: RegionCard[]
  chargebackByRegion: ChargebackRegion[]
}
interface PerPerson {
  medianUsd: number
  top1: number
  top5: number
  top10: number
  emittingPeople: number
  peopleMomDelta: number | null
  medianMomDeltaPct: number | null
}
interface TrendResp { window: { from: string; to: string }; series: unknown[]; chargeSeries: ChargeDaily[] }
interface SeasonalityResp { window: { from: string; to: string }; chargeDow: ChargeDow[] }
interface Segment { key: string; label: string; count: number; totalUsd: number; sharePct: number; avgUsd: number; medianUsd: number }
interface Concentration { activeUsers: number; totalUsd: number; top1: number; top5: number; top10: number; segments: Segment[] }
interface DriversResp { axis: string; headlineUsd: number; rows: { key: string; label: string; usd: number; sharePct: number; spendClass: string; gap_reason?: string | null }[]; concentration: Concentration }

describe('GET /reports/region (region=all) — RBAC (whole-company only)', () => {
  it('platform-admin sees the whole-company rollup', async () => {
    const gf = (await acrossHandler(evAll(gfo(), 'month=2026-07'))) as unknown as AcrossResp
    expect(gf.meta.scope).toBe('region')
    expect((gf as unknown as { width: string }).width).toBe('all-regions')
    expect((gf as unknown as { region: unknown }).region).toBeNull()
    expect(gf.kpis.genuineUsd).toBe(58)
    expect(gf.meta.coverage?.denominator).toBeNull()
    expect(gf.meta.coverage?.connected).toBe(0)
    expect(gf.meta.coverage?.nonConnected).toBe(0)
    const pa = (await acrossHandler(evAll(sess('platform-admin', 'a', regionA, acrossElevatedId), 'month=2026-07'))) as unknown as AcrossResp
    expect(pa.kpis.genuineUsd).toBe(58)
  })

  it('a region admin sees every region too, by role', async () => {
    const r = (await acrossHandler(evAll(sess('admin', 'a', regionA), 'month=2026-07'))) as unknown as AcrossResp
    expect(r.kpis.genuineUsd).toBe(58)
  })

  for (const role of ['manager', 'developer'] as const) {
    it(`a ${role} is FORBIDDEN (403) — this scope is whole-company only`, async () => {
      await expect(acrossHandler(evAll(sess(role, 'a', regionA), 'month=2026-07'))).rejects.toMatchObject({ statusCode: 403 })
      await expect(acrossDriversHandler(evAll(sess(role, 'a', regionA), 'month=2026-07'))).rejects.toMatchObject({ statusCode: 403 })
    })
  }
})

describe('GET /reports/region (region=all) — whole-company KPIs + per-region cards', () => {
  it('KPIs roll up every region; MoM + avg/user are correct', async () => {
    const r = (await acrossHandler(evAll(gfo(), 'month=2026-07'))) as unknown as AcrossResp
    expect(r.kpis.genuineUsd).toBe(58)
    expect(r.kpis.activeUsers).toBe(3)
    expect(r.kpis.avgPerUserUsd).toBeCloseTo(58 / 3, 6)
    expect(r.kpis.momDeltaPct).toBeCloseTo(28 / 30, 6)
  })

  it('per-region cards carry genuine, share, active users, avg/user — and sum back to the headline', async () => {
    const r = (await acrossHandler(evAll(gfo(), 'month=2026-07'))) as unknown as AcrossResp
    const byName = new Map(r.regionCards.map((c) => [c.displayName, c]))
    const a = byName.get('Region A')!
    const b = byName.get('Region B')!
    expect(a.genuineUsd).toBe(50)
    expect(a.activeUsers).toBe(2)
    expect(a.avgPerUserUsd).toBe(25)
    expect(b.genuineUsd).toBe(8)
    expect(b.activeUsers).toBe(1)
    const sum = r.regionCards.reduce((acc, c) => acc + c.genuineUsd, 0)
    expect(sum).toBe(58)
    expect(r.regionCards.reduce((acc, c) => acc + c.sharePct, 0)).toBeCloseTo(1, 6)
    expect(a.sharePct).toBeCloseTo(50 / 58, 6)
  })

  it('pool-utilisation mode: chargeable = Anthropic only + Copilot "pending"; chargeback mode folds Copilot in', async () => {
    delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    const pool = (await acrossHandler(evAll(gfo(), 'month=2026-07'))) as unknown as AcrossResp
    expect(pool.copilot.mode).toBe('pool-utilisation')
    expect(pool.copilot.pending).toBe(true)
    expect(pool.kpis.anthropicChargeableUsd).toBe(12)
    expect(pool.kpis.chargeableUsd).toBe(12)
    const regionA_pool = pool.regionCards.find((c) => c.displayName === 'Region A')!
    expect(regionA_pool.chargeableUsd).toBe(12)

    process.env.NUXT_COPILOT_CHARGEBACK_ENABLED = 'true'
    try {
      const cb = (await acrossHandler(evAll(gfo(), 'month=2026-07'))) as unknown as AcrossResp
      expect(cb.copilot.mode).toBe('chargeback')
      expect(cb.copilot.pending).toBe(false)
      expect(cb.kpis.chargeableUsd).toBe(132)
      const regionA_cb = cb.regionCards.find((c) => c.displayName === 'Region A')!
      expect(regionA_cb.chargeableUsd).toBe(132)
    } finally {
      delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    }
  })
})

describe('GET /reports/region (region=all) — Active people counts who SPENT, and the median divides by the same cohort', () => {
  it('a zero-cost record is a row in the lane, not a person who spent', async () => {
    const r = (await acrossHandler(evAll(gfo(), 'month=2026-04'))) as unknown as AcrossResp
    expect(r.kpis.genuineUsd).toBe(120)
    expect(r.kpis.activeUsers).toBe(3)
    const [{ n }] = await t.client<{ n: number }[]>`
      SELECT COUNT(DISTINCT teammate_id)::int AS n FROM v_complete_usage
      WHERE ts_event >= '2026-04-01'::timestamptz AND ts_event < '2026-05-01'::timestamptz`
    expect(n).toBe(4)
  })

  it('the daily sparkline series counts the SAME population as the tile above it', async () => {
    const r = (await acrossHandler(evAll(gfo(), 'month=2026-04'))) as unknown as AcrossResp
    const byDay = new Map(r.dailyMetrics.map((d) => [d.day, d]))
    expect(byDay.get('2026-04-20')).toMatchObject({ genuineUsd: 120, activeUsers: 3 })
  })

  it('publishes the cohort median and its three percentiles, over the WHOLE cohort', async () => {
    const r = (await acrossHandler(evAll(gfo(), 'month=2026-04'))) as unknown as AcrossResp
    expect(r.perPerson.medianUsd).toBe(40)
    expect(r.perPerson.top1).toBeCloseTo(60 / 120, 6)
    expect(r.perPerson.top5).toBeCloseTo(60 / 120, 6)
    expect(r.perPerson.top10).toBeCloseTo(60 / 120, 6)
  })

  it('a median is not a mean — March [10, 30] reads 30, where the mean is 20', async () => {
    const r = (await acrossHandler(evAll(gfo(), 'month=2026-03'))) as unknown as AcrossResp
    expect(r.kpis.genuineUsd).toBe(40)
    expect(r.kpis.activeUsers).toBe(2)
    expect(r.perPerson.medianUsd).toBe(30)
  })

  it('splits the people who SPEND from the people EMITTING through TokenScope', async () => {
    const r = (await acrossHandler(evAll(gfo(), 'month=2026-04'))) as unknown as AcrossResp
    expect(r.perPerson.emittingPeople).toBe(2)
    expect(r.kpis.activeUsers).toBe(3)
  })

  it('the count delta is ABSOLUTE and the median delta is a ratio, both PACED to the previous month', async () => {
    const r = (await acrossHandler(evAll(gfo(), 'month=2026-04'))) as unknown as AcrossResp
    expect(r.perPerson.peopleMomDelta).toBe(1)
    expect(r.perPerson.medianMomDeltaPct).toBeCloseTo((40 - 30) / 30, 6)
  })

  it('withholds BOTH deltas in range mode — an arbitrary span has no previous month', async () => {
    const r = (await acrossHandler(
      evAll(gfo(), 'from=2026-03-01&to=2026-04-30'),
    )) as unknown as AcrossResp
    expect(r.perPerson.peopleMomDelta).toBeNull()
    expect(r.perPerson.medianMomDeltaPct).toBeNull()
    expect(r.kpis.activeUsers).toBe(3)
    expect(r.perPerson.medianUsd).toBe(40)
  })
})

describe('GET /reports/region/drivers (region=all) — sum-back = headline (every axis)', () => {
  const axes = ['practice', 'teammate', 'model', 'project'] as const
  for (const axis of axes) {
    it(`axis=${axis}: Σ rows = headline = company genuine, shares sum to 1`, async () => {
      const d = (await acrossDriversHandler(evAll(gfo(), `month=2026-07&axis=${axis}`))) as unknown as DriversResp
      const sum = d.rows.reduce((a, r) => a + r.usd, 0)
      expect(sum).toBeCloseTo(d.headlineUsd, 6)
      expect(d.headlineUsd).toBe(58)
      expect(d.rows.reduce((a, r) => a + r.sharePct, 0)).toBeCloseTo(1, 6)
    })
  }

  it('the model axis REASON-TYPES the Copilot-gap remainder — no untyped bucket left', async () => {
    const d = (await acrossDriversHandler(evAll(gfo(), 'month=2026-07&axis=model'))) as unknown as DriversResp
    const gap = d.rows.find((r) => r.gap_reason === 'provider-day-grain')
    expect(gap).toBeDefined()
    expect(gap!.usd).toBe(30)
    expect(gap!.key).toBe(`${UNATTRIBUTED_MODEL_KEY}:provider-day-grain`)
    expect(gap!.label).toBe(MODEL_GAP_REASON_LABELS['provider-day-grain'])
    expect(d.rows.some((r) => r.key === UNATTRIBUTED_MODEL_KEY)).toBe(false)
    expect(d.rows.some((r) => r.label === UNATTRIBUTED_MODEL_LABEL)).toBe(false)
  })

  it('before the rollup refreshes, the model axis still totals what the other axes total', async () => {
    const [{ inst }] = await t.client<{ inst: string }[]>`SELECT instance_id::text AS inst FROM attribution_record WHERE teammate_id = ${alice}::uuid LIMIT 1`
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES (${inst}::uuid, ${alice}::uuid, ${regionA}::uuid, ${unitA}::uuid, NULL::uuid, 'claude-code', 'claude-sonnet-4-6', 'input', 1000, 7, 'tier-1', 'estimated', '2026-07-03T00:00:00Z'::timestamptz, 'conv-unrolled-up')`
    try {
      const totals: Record<string, number> = {}
      for (const axis of ['practice', 'model', 'project'] as const) {
        totals[axis] = ((await acrossDriversHandler(evAll(gfo(), `month=2026-07&axis=${axis}`))) as unknown as DriversResp).headlineUsd
      }
      expect(totals.model).toBe(totals.practice)
      expect(totals.model).toBe(totals.project)
    } finally {
      await t.client`DELETE FROM attribution_record WHERE claude_session_id = 'conv-unrolled-up'`
    }
  })

  it('the project axis re-cuts the SAME total into the tagged project + an UNTAGGED bucket', async () => {
    const d = (await acrossDriversHandler(evAll(gfo(), 'month=2026-07&axis=project'))) as unknown as DriversResp
    expect(d.rows.find((r) => r.label === 'Project X')!.usd).toBe(20)
    expect(d.rows.find((r) => r.label === 'Untagged')!.usd).toBe(38)
    expect(d.rows.some((r) => r.label === UNATTRIBUTED_MODEL_LABEL)).toBe(false)
  })

  it('a saved ?axis=region URL falls back to project — the region pivot is retired', async () => {
    const d = (await acrossDriversHandler(evAll(gfo(), 'month=2026-07&axis=region'))) as unknown as DriversResp & { axis: string }
    expect(d.axis).toBe('project')
    const labels = d.rows.map((r) => r.label)
    expect(labels).not.toContain('Region A')
    expect(labels).not.toContain('Region B')
    expect(labels).toContain('Project X')
  })

  it('the untagged bucket is the LAST row, never row one, and is still in the sum', async () => {
    const d = (await acrossDriversHandler(evAll(gfo(), 'month=2026-07&axis=project'))) as unknown as DriversResp
    expect(d.rows.at(-1)!.label).toBe('Untagged')
    expect(d.rows[0]!.label).toBe('Project X')
    expect(d.rows.at(-1)!.usd).toBeGreaterThan(d.rows[0]!.usd)
    expect(d.rows.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(d.headlineUsd, 6)
  })

  it('a project row carries its OWN live allocation as budgetUsd', async () => {
    const d = (await acrossDriversHandler(evAll(gfo(), 'month=2026-07&axis=project'))) as unknown as DriversResp
    const projectX = d.rows.find((r) => r.label === 'Project X')!
    expect(projectX.budgetUsd).toBe(40)
    expect(projectX.usd).toBe(20)
  })

  it('the untagged bucket carries NO budget field — "no budget set" would be a false claim', async () => {
    const d = (await acrossDriversHandler(evAll(gfo(), 'month=2026-07&axis=project'))) as unknown as DriversResp
    const untagged = d.rows.find((r) => r.label === 'Untagged')!
    expect(untagged.budgetUsd).toBeUndefined()
  })

  it('a pure-Copilot teammate row is `pooled-usage`; a Claude teammate is `indicative`', async () => {
    const d = (await acrossDriversHandler(evAll(gfo(), 'month=2026-07&axis=teammate'))) as unknown as DriversResp
    expect(d.rows.find((r) => r.label === 'dave@a.test')!.spendClass).toBe('pooled-usage')
    expect(d.rows.find((r) => r.label === 'alice@a.test')!.spendClass).toBe('indicative')
  })
})

describe('GET /reports/region/drivers (region=all) — concentration math (known answer)', () => {
  it('top-1/5/10% cohort shares use k = max(1, round(N×p))', async () => {
    const d = (await acrossDriversHandler(evAll(gfo(), 'month=2026-05&axis=teammate'))) as unknown as DriversResp
    const c = d.concentration
    expect(c.activeUsers).toBe(30)
    expect(c.totalUsd).toBe(4650)
    expect(c.top1).toBeCloseTo(300 / 4650, 6)
    expect(c.top5).toBeCloseTo(590 / 4650, 6)
    expect(c.top10).toBeCloseTo(870 / 4650, 6)
  })

  it('power/heavy/typical/light segments carry count, share, avg + median', async () => {
    const d = (await acrossDriversHandler(evAll(gfo(), 'month=2026-05&axis=teammate'))) as unknown as DriversResp
    const seg = new Map(d.concentration.segments.map((s) => [s.key, s]))

    const power = seg.get('power')!
    expect([power.count, power.totalUsd, power.avgUsd, power.medianUsd]).toEqual([2, 590, 295, 300])
    expect(power.sharePct).toBeCloseTo(590 / 4650, 6)

    const heavy = seg.get('heavy')!
    expect([heavy.count, heavy.totalUsd, heavy.avgUsd, heavy.medianUsd]).toEqual([5, 1300, 260, 260])
    expect(heavy.sharePct).toBeCloseTo(1300 / 4650, 6)

    const typical = seg.get('typical')!
    expect([typical.count, typical.totalUsd, typical.avgUsd, typical.medianUsd]).toEqual([15, 2400, 160, 160])
    expect(typical.sharePct).toBeCloseTo(2400 / 4650, 6)

    const light = seg.get('light')!
    expect([light.count, light.totalUsd, light.avgUsd, light.medianUsd]).toEqual([8, 360, 45, 50])
    expect(light.sharePct).toBeCloseTo(360 / 4650, 6)

    expect(d.concentration.segments.reduce((a, s) => a + s.count, 0)).toBe(30)
    expect(d.concentration.segments.reduce((a, s) => a + s.totalUsd, 0)).toBe(4650)
  })
})

describe('GET /reports/region/drivers (region=all) — range mode windows the FULL range (not one month)', () => {
  const RANGE = 'from=2026-06-01&to=2026-07-31'

  it('teammate drivers sum over June + July (88), NOT a single month', async () => {
    const d = (await acrossDriversHandler(evAll(gfo(), `${RANGE}&axis=teammate`))) as unknown as DriversResp
    expect(d.headlineUsd).toBe(88)
    const byName = new Map(d.rows.map((r) => [r.label, r.usd]))
    expect(byName.get('alice@a.test')).toBe(35)
    expect(byName.get('bob@b.test')).toBe(8)
    expect(byName.get('dave@a.test')).toBe(45)
    expect(d.rows.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(88, 6)
  })

  it('the drivers CSV export windows the SAME range — byte-identical to the screen figures', async () => {
    const json = (await acrossDriversHandler(evAll(gfo(), `${RANGE}&axis=teammate`))) as unknown as DriversResp
    const csv = (await exportHandler(ev(gfo(), `scope=region&region=all&report=drivers&axis=teammate&${RANGE}`))) as unknown as string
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
    expect(csv).toContain('dave@a.test,45.00,')
  })
})

describe('GET /reports/region (region=all) — §A dailyMetrics + §B chargeback MoM', () => {
  it('dailyMetrics is the §A per-day series (genuine / tokens / active users), summing to the headline', async () => {
    const r = (await acrossHandler(evAll(gfo(), 'month=2026-07'))) as unknown as AcrossResp
    const byDay = new Map(r.dailyMetrics.map((d) => [d.day, d]))
    expect(byDay.get('2026-07-02')).toMatchObject({ genuineUsd: 28, tokens: 2000, activeUsers: 2 })
    expect(byDay.get('2026-07-10')).toMatchObject({ genuineUsd: 30, tokens: 0, activeUsers: 1 })
    expect(r.dailyMetrics.reduce((a, d) => a + d.genuineUsd, 0)).toBe(58)
    expect(r.dailyMetrics.length).toBe(31)
    expect(byDay.get('2026-07-01')).toMatchObject({ genuineUsd: 0, tokens: 0, activeUsers: 0 })
    expect(byDay.get('2026-07-31')).toMatchObject({ genuineUsd: 0, tokens: 0, activeUsers: 0 })
  })

  it('ships the settled edge the series were cut on, as a real UTC day', async () => {
    const r = (await acrossHandler(evAll(gfo(), 'month=2026-07'))) as unknown as AcrossResp
    expect(r.meta.settledThrough).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(r.meta.settledThrough! < new Date().toISOString().slice(0, 10)).toBe(true)
  })

  it('chargeMomDeltaPct compares two CLOSED calendar months; the in-progress month is null (§B, never usage)', async () => {
    delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    const june = (await acrossHandler(evAll(gfo(), 'month=2026-06'))) as unknown as AcrossResp
    expect(june.kpis.chargeMomDeltaPct).toBeCloseTo(1.0, 6)
    const currentMonth = new Date().toISOString().slice(0, 7)
    const cur = (await acrossHandler(evAll(gfo(), `month=${currentMonth}`))) as unknown as AcrossResp
    expect(cur.kpis.chargeMomDeltaPct).toBeNull()
  })

  it('chargeMomDeltaPct is null in custom-range mode (no month anchor)', async () => {
    const r = (await acrossHandler(evAll(gfo(), 'from=2026-07-01&to=2026-07-31'))) as unknown as AcrossResp
    expect(r.kpis.chargeMomDeltaPct).toBeNull()
  })

  it('chargebackByRegion ranks off the bill lane — a region with charge but NO in-window usage appears + sums to the chargeable', async () => {
    delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    const r = (await acrossHandler(evAll(gfo(), 'month=2026-08'))) as unknown as AcrossResp
    const d = r.chargebackByRegion.find((x) => x.label === 'Region D')
    expect(d).toBeDefined()
    expect(d!.chargeableUsd).toBe(25)
    expect(r.regionCards.some((c) => c.displayName === 'Region D')).toBe(false)
    expect(r.chargebackByRegion.reduce((a, x) => a + x.chargeableUsd, 0)).toBe(r.kpis.chargeableUsd)
    expect(r.kpis.chargeableUsd).toBe(25)
  })
})

describe('GET /reports/region (region=all) — §B chargeback bill-lane cards (Anthropic per-teammate)', () => {
  it('KPI billed figures come from the ANTHROPIC per-teammate bill lane (not usage)', async () => {
    delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    const r = (await acrossHandler(evAll(gfo(), 'month=2026-07'))) as unknown as AcrossResp
    expect(r.kpis.billedTeammates).toBe(1)
    expect(r.kpis.billedTokens).toBe(1000)
    expect(r.kpis.avgChargePerBilledUser).toBe(12)
    expect(r.kpis.activeUsers).toBe(3)
  })

  it('chargebackProviderSplit is Anthropic vs Copilot pooled, GATED on copilotChargeback', async () => {
    delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    const pool = (await acrossHandler(evAll(gfo(), 'month=2026-07'))) as unknown as AcrossResp
    expect(pool.chargebackProviderSplit.anthropicUsd).toBe(12)
    expect(pool.chargebackProviderSplit.copilotUsd).toBeNull()
    expect(pool.chargebackProviderSplit.anthropicUsd).toBe(pool.kpis.chargeableUsd)

    process.env.NUXT_COPILOT_CHARGEBACK_ENABLED = 'true'
    try {
      const cb = (await acrossHandler(evAll(gfo(), 'month=2026-07'))) as unknown as AcrossResp
      expect(cb.chargebackProviderSplit.anthropicUsd).toBe(12)
      expect(cb.chargebackProviderSplit.copilotUsd).toBe(120)
      expect(cb.chargebackProviderSplit.anthropicUsd + (cb.chargebackProviderSplit.copilotUsd ?? 0)).toBe(
        cb.kpis.chargeableUsd,
      )
    } finally {
      delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    }
  })

  it('chargeDaily is the §B ANTHROPIC per-DAY series (day-grained, zero-filled, Copilot absent)', async () => {
    const r = (await acrossHandler(evAll(gfo(), 'month=2026-07'))) as unknown as AcrossResp
    const byDay = new Map(r.chargeDaily.map((d) => [d.day, d.chargeUsd]))
    expect(byDay.get('2026-07-01')).toBe(12)
    expect(r.chargeDaily.length).toBe(31)
    expect(r.chargeDaily.reduce((a, d) => a + d.chargeUsd, 0)).toBe(12)
    expect(byDay.get('2026-07-15')).toBe(0)
  })

  it('the trend endpoint carries the §B chargeSeries alongside the §A series (day-grained)', async () => {
    const r = (await acrossTrendHandler(evAll(gfo(), 'month=2026-07'))) as unknown as TrendResp
    const byDay = new Map(r.chargeSeries.map((d) => [d.day, d.chargeUsd]))
    expect(byDay.get('2026-07-01')).toBe(12)
    expect(r.chargeSeries.reduce((a, d) => a + d.chargeUsd, 0)).toBe(12)
  })

  it('the seasonality endpoint carries the §B day-of-week chargeback (7 buckets, Mon..Sun)', async () => {
    const r = (await acrossSeasonalityHandler(evAll(gfo(), 'month=2026-07'))) as unknown as SeasonalityResp
    expect(r.chargeDow.length).toBe(7)
    expect(r.chargeDow.map((b) => b.dow)).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(r.chargeDow.reduce((a, b) => a + b.chargeUsd, 0)).toBe(12)
    const dow = isoDow0('2026-07-01')
    expect(r.chargeDow.find((b) => b.dow === dow)!.chargeUsd).toBe(12)
  })
})

describe('GET /reports/region (region=all) — month-boundary invariance', () => {
  it('Σ per-month (May + June + July) = the unbounded whole-company total', async () => {
    const may = (await acrossHandler(evAll(gfo(), 'month=2026-05'))) as unknown as AcrossResp
    const june = (await acrossHandler(evAll(gfo(), 'month=2026-06'))) as unknown as AcrossResp
    const july = (await acrossHandler(evAll(gfo(), 'month=2026-07'))) as unknown as AcrossResp
    expect(may.kpis.genuineUsd).toBe(4650)
    expect(june.kpis.genuineUsd).toBe(30)
    expect(july.kpis.genuineUsd).toBe(58)
    const [{ total }] = await t.client<{ total: string }[]>`
      SELECT COALESCE(SUM(cost_usd), 0)::text AS total FROM v_complete_usage
      WHERE ts_event >= '2026-05-01T00:00:00Z'::timestamptz
        AND ts_event <  '2026-08-01T00:00:00Z'::timestamptz`
    expect(may.kpis.genuineUsd + june.kpis.genuineUsd + july.kpis.genuineUsd).toBe(Number(total))
    expect(Number(total)).toBe(4738)
  })
})

describe('GET /reports/export?scope=region&region=all — byte-identical + RBAC', () => {
  it('the drivers CSV rows carry the SAME spend + share as the JSON endpoint', async () => {
    const json = (await acrossDriversHandler(evAll(gfo(), 'month=2026-07&axis=teammate'))) as unknown as DriversResp
    const csv = (await exportHandler(ev(gfo(), 'scope=region&region=all&report=drivers&axis=teammate&month=2026-07'))) as unknown as string
    expect(typeof csv).toBe('string')
    const lines = csv.trim().split('\n')
    expect(lines[0]).toMatch(/^# tokenscope across-regions drivers/)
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
    expect(csv).toContain('dave@a.test,30.00,51.7,pooled-usage')
  })

  it('the concentration CSV carries the hand-computed cohorts + segments', async () => {
    const csv = (await exportHandler(ev(gfo(), 'scope=region&region=all&report=concentration&month=2026-05'))) as unknown as string
    expect(csv).toMatch(/^# tokenscope across-regions concentration/)
    expect(csv).toContain('cohort,share_pct')
    expect(csv).toContain(`Top 1%,${((300 / 4650) * 100).toFixed(1)}`)
    expect(csv).toContain('segment,users,spend_usd,share_pct,avg_usd,median_usd')
    expect(csv).toContain('Power users,2,590.00,12.7,295.00,300.00')
    expect(csv).toContain('Light users,8,360.00,7.7,45.00,50.00')
  })

  it('the region-comparison CSV lists every region (§A usage; no month-grained chargeable column)', async () => {
    const csv = (await exportHandler(ev(gfo(), 'scope=region&region=all&report=regions&month=2026-07'))) as unknown as string
    expect(csv).toContain('region,genuine_usd,active_users,avg_per_user_usd,share_pct')
    expect(csv).not.toContain('chargeable_usd')
    expect(csv).toContain('Region A,50.00,2,25.00,86.2')
    expect(csv).toContain('Region B,8.00,1,8.00,13.8')
  })

  it('a manager is FORBIDDEN from the whole-company export (403); a region admin has it', async () => {
    const query = 'scope=region&region=all&report=drivers&month=2026-07'
    expect(await exportHandler(ev(sess('admin', 'a', regionA), query))).toBe(await exportHandler(ev(gfo(), query)))
    await expect(
      exportHandler(ev(sess('manager', 'a', regionA), query)),
    ).rejects.toMatchObject({ statusCode: 403 })
  })
})

describe('GET /reports/export — the retired scope values still resolve, byte-identically', () => {
  it('scope=across-regions ⇒ scope=region&region=all (the whole-company width)', async () => {
    const legacy = (await exportHandler(
      ev(gfo(), 'scope=across-regions&report=drivers&axis=teammate&month=2026-07'),
    )) as unknown as string
    const current = (await exportHandler(
      ev(gfo(), 'scope=region&region=all&report=drivers&axis=teammate&month=2026-07'),
    )) as unknown as string
    expect(legacy).toBe(current)
    expect(legacy).toContain('dave@a.test')
  })

  it('scope=regional ⇒ scope=region, keeping the region it carried', async () => {
    const legacy = (await exportHandler(
      ev(gfo(), `scope=regional&report=drivers&axis=model&region=${regionB}&month=2026-07`),
    )) as unknown as string
    const current = (await exportHandler(
      ev(gfo(), `scope=region&report=drivers&axis=model&region=${regionB}&month=2026-07`),
    )) as unknown as string
    expect(legacy).toBe(current)
    const wholeCompany = (await exportHandler(
      ev(gfo(), 'scope=region&region=all&report=drivers&axis=model&month=2026-07'),
    )) as unknown as string
    expect(legacy).not.toBe(wholeCompany)
  })

  it('a stray region beside scope=across-regions does NOT narrow it', async () => {
    const strayed = (await exportHandler(
      ev(gfo(), `scope=across-regions&report=drivers&axis=teammate&region=${regionB}&month=2026-07`),
    )) as unknown as string
    const wholeCompany = (await exportHandler(
      ev(gfo(), 'scope=region&region=all&report=drivers&axis=teammate&month=2026-07'),
    )) as unknown as string
    expect(strayed).toBe(wholeCompany)
  })

  it('the retired values carry the SAME gate, not a way around it', async () => {
    await expect(
      exportHandler(ev(sess('manager', 'a', regionA), 'scope=across-regions&report=drivers&month=2026-07')),
    ).rejects.toMatchObject({ statusCode: 403 })
  })
})
