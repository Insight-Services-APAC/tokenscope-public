// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { injectTestSession } from '../../helpers/auth'
import { grantReportAccess } from '../helpers/report-access'
import { buildUsageRollup } from '../helpers/usage-rollup'
import type { Session } from '../../../server/utils/auth'
import indexHandler from '../../../server/api/v1/reports/finance/index.get'
import drillHandler from '../../../server/api/v1/reports/finance/[couId].get'
import exportHandler from '../../../server/api/v1/reports/export.get'
import { closeReportingSnapshot } from '../../../server/governance/reporting-snapshot'

let t: TestDb
let regionA = ''
let regionB = ''
let ccA = ''
let ccB = ''
let orgO1 = ''
let alice = ''
let bob = ''
let carol = ''
let evan = ''
// why(rbac): a dedicated teammate for platform-admin; grants are keyed on teammate id, and the shared sess() sentinel also backs this file's 403 cases.
let financeElevatedId = ''

const ev = (session: Session, query = '', params: Record<string, string> = {}) => {
  const url = '/x' + (query ? `?${query}` : '')
  const headers: Record<string, string> = { host: 'localhost:3450', origin: 'http://localhost:3450' }
  const e = {
    method: 'GET',
    path: url,
    context: { params },
    node: {
      req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, get headers() { return { ...headers } } },
      res: { _headers: {} as Record<string, unknown>, statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, appendHeader() {}, get headersSent() { return false } },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as unknown as Parameters<typeof indexHandler>[0]
}
const sess = (role: string, orgPath: string, regionId: string, teammateId = '00000000-0000-0000-0000-000000000009'): Session =>
  ({ teammateId, email: 'x@x.test', displayName: 'X', role, regionId, orgPath, issuedAt: new Date().toISOString() } as unknown as Session)

const gfo = () => sess('platform-admin', 'a', regionA, financeElevatedId)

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

  const mkUnit = async (region: string, path: string, code: string, costOwning: boolean, type = 'bu') => {
    await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${region}::uuid, ${path}::ltree, ${code}, ${code}, ${type}, ${costOwning})`
    const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE region_id=${region}::uuid AND code=${code}`
    return r!.id
  }
  ccA = await mkUnit(regionA, 'a', 'a', true)
  await mkUnit(regionA, 'a.team', 'a-team', false, 'team')
  ccB = await mkUnit(regionB, 'b', 'b', true)

  const mkTeammate = async (region: string, path: string, email: string) => {
    const [u] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE region_id=${region}::uuid AND path=${path}::ltree`
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      VALUES ('oid-'||${email}, ${email}, ${email}, ${region}::uuid, ${u!.id}::uuid, true)`
    const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${email}`
    return r!.id
  }
  alice = await mkTeammate(regionA, 'a.team', 'alice@a.test')
  bob = await mkTeammate(regionA, 'a.team', 'bob@a.test')
  carol = await mkTeammate(regionA, 'a.team', 'carol@a.test')
  evan = await mkTeammate(regionA, 'a.team', 'evan@a.test')
  const bianca = await mkTeammate(regionB, 'b', 'bianca@b.test')

  await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, role, is_active)
    VALUES ('oid-finops-elevated', 'finops-elevated@a.test', 'Finops Elevated', ${regionA}::uuid, ${ccA}::uuid, 'platform-admin', true)`
  ;[{ id: financeElevatedId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email='finops-elevated@a.test'`
  await grantReportAccess(t.client, financeElevatedId)

  const mkInstance = async (teammateId: string, region: string, path: string) => {
    const [u] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE region_id=${region}::uuid AND path=${path}::ltree`
    await t.client`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
      VALUES (gen_random_uuid(), 'p', ${teammateId}::uuid, 'claude-code', ${region}::uuid, ${u!.id}::uuid, 'h', 'P')`
    const [r] = await t.client<{ id: string }[]>`SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${teammateId}::uuid LIMIT 1`
    return r!.id
  }
  const aliceInst = await mkInstance(alice, regionA, 'a.team')
  const evanInst = await mkInstance(evan, regionA, 'a.team')
  const bobInst = await mkInstance(bob, regionA, 'a.team')
  const biancaInst = await mkInstance(bianca, regionB, 'b')

  const ar = async (inst: string, tm: string, region: string, cou: string, cost: number, day: string) => {
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES (${inst}::uuid, ${tm}::uuid, ${region}::uuid, ${cou}::uuid, ${cou}::uuid, NULL::uuid, 'claude-code', 'claude-sonnet-4-6', 'input', 1000, ${cost}, 'tier-1', 'estimated', ${day}::timestamptz, ${'conv-' + tm + day})`
  }
  await ar(aliceInst, alice, regionA, ccA, 30, '2026-04-05T00:00:00Z')
  await ar(evanInst, evan, regionA, ccA, 40, '2026-04-06T00:00:00Z')
  await ar(aliceInst, alice, regionA, ccA, 30, '2026-05-05T00:00:00Z')
  await ar(bobInst, bob, regionA, ccA, 20, '2026-05-06T00:00:00Z')
  await ar(biancaInst, bianca, regionB, ccB, 10, '2026-05-07T00:00:00Z')

  const asp = async (tm: string, cost: number, exempt: boolean, day: string) => {
    await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
      VALUES (${tm}::uuid, ${day}::date, 'claude-code', 500, 500, ${cost}, 'anthropic-analytics-api', ${exempt})`
  }
  await asp(alice, 30, false, '2026-04-05')
  await asp(evan, 40, true, '2026-04-06')
  await asp(alice, 30, false, '2026-05-05')
  await asp(bob, 20, false, '2026-05-06')
  await asp(bianca, 10, false, '2026-05-07')

  await t.client`INSERT INTO provider_enterprise (provider, external_id, display_name)
    VALUES ('github', 'ent-x', 'Enterprise X')`
  const [{ id: entId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM provider_enterprise WHERE external_id='ent-x'`
  await t.client`INSERT INTO provider_org (provider, external_org_id, display_name, provider_enterprise_id, cost_owning_unit_id)
    VALUES ('github', 'octo', 'Octo Org', ${entId}::uuid, ${ccA}::uuid)`
  ;[{ id: orgO1 }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM provider_org WHERE external_org_id='octo'`
  await t.client`INSERT INTO copilot_pool_bill (month, provider_enterprise_id, provider_org_id, cost_owning_unit_id, seats, license_net_usd, overage_net_usd, included_allowance_usd, usage_gross_usd)
    VALUES ('2026-05-01'::date, ${entId}::uuid, ${orgO1}::uuid, ${ccA}::uuid, 4, 200, 100, 400, 500)`
  await t.client`INSERT INTO copilot_pool_bill (month, provider_enterprise_id, provider_org_id, cost_owning_unit_id, seats, license_net_usd, overage_net_usd, included_allowance_usd, usage_gross_usd)
    VALUES ('2026-06-01'::date, ${entId}::uuid, ${orgO1}::uuid, ${ccA}::uuid, 4, NULL, 50, 400, 600)`
  await t.client`INSERT INTO copilot_pool_bill (month, provider_enterprise_id, provider_org_id, cost_owning_unit_id, seats, license_net_usd, overage_net_usd, included_allowance_usd, usage_gross_usd)
    VALUES ('2026-07-01'::date, ${entId}::uuid, ${orgO1}::uuid, ${ccA}::uuid, 4, 200, 80, 400, 300)`
  await t.client`INSERT INTO copilot_pool_bill (month, provider_enterprise_id, provider_org_id, cost_owning_unit_id, seats, license_net_usd, overage_net_usd, included_allowance_usd, usage_gross_usd)
    VALUES ('2026-08-01'::date, ${entId}::uuid, ${orgO1}::uuid, ${ccA}::uuid, 4, 200, 60, 400, 300)`

  const rr = async (tm: string, usd: number, day: string, category = 'copilot_interactive') => {
    await t.client`INSERT INTO reconciliation_record
        (teammate_id, provider, enterprise_ref, period_date, category, scope, actual_usd, otel_attributed_usd, delta_usd, spend_class, disposition, status)
      VALUES (${tm}::uuid, 'github', 'ent-x', ${day}::date, ${category}, 'teammate', ${usd}, 0, ${usd}, 'indicative', 'ingest_only', 'proposed')`
  }
  await rr(alice, 200, '2026-05-15')
  await rr(alice, 50, '2026-05-15', 'copilot_coding_agent')
  await rr(bob, 150, '2026-05-15')
  await rr(carol, 50, '2026-05-15')
  await rr(alice, 50, '2026-07-15')
  await rr(bob, 40, '2026-07-15')

  await buildUsageRollup(t.db)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

interface CouRow { couId: string | null; code: string | null; displayName: string; anthropicUsd: number; copilotUsd: number; copilotPending: boolean; chargeableUsd: number }
interface IndexResp {
  meta: { scope: string; month: string }
  billCheck: { chargebackUsd: number; billUsd: number; deltaUsd: number; matched: boolean; unsettled: boolean; copilotChargebackUsd: number; providers: { provider: string; billUsd: number; unsettled: boolean }[] }
  cous: CouRow[]
  copilot: { mode: string; pending: boolean; unclassifiedWarning: boolean }
  exemptGap: { indicativeUsageUsd: number; chargebackUsd: number; gapUsd: number; copilotChargebackUsd: number }
  region: string | null
  regionName: string | null
  homingNote: string
}
interface DrillResp {
  cou: { id: string; displayName: string }
  anthropicCharges: { teammateId: string; label: string; chargeUsd: number }[]
  anthropicChargeableUsd: number
  copilot: { mode: string; pending: boolean; pooledLines: { orgId: string | null; label: string; licenseUsd: number; overageUsd: number; netUsd: number; unsettled: boolean }[] | null; poolUtilisation: { usageGrossUsd: number; poolUsd: number; utilisation: number | null } | null; chargeableUsd: number | null; licenseNetUsd: number; overageNetUsd: number; unsettled: boolean }
  chargeableUsd: number
  projectOverlay: { label: string; usd: number; spendClass: string }[]
  projectHeadlineUsd: number
  overageDrivers: { overageNetUsd: number; perSeatShareUsd: number; rows: { key: string; label: string; usd: number; sharePct: number; spendClass: string }[] } | null
}

const couOf = (r: IndexResp, code: string) => r.cous.find((c) => c.code === code)

describe('GET /reports/finance — RBAC (role default, no grants)', () => {
  it('platform-admin sees the whole-company chargeback pack', async () => {
    const pa = (await indexHandler(ev(sess('platform-admin', 'a', regionA, financeElevatedId), 'month=2026-05'))) as unknown as IndexResp
    expect(pa.meta.scope).toBe('finance')
  })

  for (const role of ['admin', 'manager', 'developer', 'finance', 'global-finops'] as const) {
    it(`a ${role} is FORBIDDEN (403) without a grant; neither retired enum member is a gate`, async () => {
      await expect(indexHandler(ev(sess(role, 'a', regionA), 'month=2026-05'))).rejects.toMatchObject({ statusCode: 403 })
      await expect(drillHandler(ev(sess(role, 'a', regionA), 'month=2026-05', { couId: ccA }))).rejects.toMatchObject({ statusCode: 403 })
      await expect(exportHandler(ev(sess(role, 'a', regionA), 'scope=finance&month=2026-05'))).rejects.toMatchObject({ statusCode: 403 })
    })
  }
})

describe('GET /reports/finance — meta.usageFreshness', () => {
  interface FreshResp { meta: { asOfDate: string | null; usageFreshness?: { countedThrough: string | null; now: string; late: boolean } } }
  const pa = () => sess('platform-admin', 'a', regionA, financeElevatedId)

  it('no finished usage-rollup run: nothing to be "up to", and late', async () => {
    await t.client`DELETE FROM worker_run WHERE worker_name = 'usage-rollup'`
    const r = (await indexHandler(ev(pa(), 'month=2026-03'))) as unknown as FreshResp
    expect(r.meta.usageFreshness?.countedThrough).toBeNull()
    expect(r.meta.usageFreshness?.late).toBe(true)
  })

  it('a run a minute ago with nothing waiting: counted up to that run, not late', async () => {
    await t.client`DELETE FROM usage_unit_dirty`
    await t.client`DELETE FROM usage_rollup_refresh`
    await t.client`DELETE FROM usage_rollup_rebuild`
    const finished = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000)
    await t.client`INSERT INTO worker_run (worker_name, started_at, finished_at, status)
      VALUES ('usage-rollup', ${finished.toISOString()}::timestamptz - interval '2 minutes',
              ${finished.toISOString()}::timestamptz, 'success')`
    try {
      const r = (await indexHandler(ev(pa(), 'month=2026-04'))) as unknown as FreshResp
      expect(r.meta.usageFreshness?.countedThrough).toBe(finished.toISOString())
      expect(r.meta.usageFreshness?.late).toBe(false)
      expect(r.meta.asOfDate === null || /^\d{4}-\d{2}-\d{2}$/.test(r.meta.asOfDate)).toBe(true)
    } finally {
      await t.client`DELETE FROM worker_run WHERE worker_name = 'usage-rollup'`
    }
  })
})

describe('GET /reports/finance — the Σ=bill check row (green matched / RED unsettled)', () => {
  it('a settled month with a read license reconciles GREEN (Σ chargeback = Σ bill)', async () => {
    delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    const r = (await indexHandler(ev(gfo(), 'month=2026-05'))) as unknown as IndexResp
    expect(r.billCheck.chargebackUsd).toBeCloseTo(360, 6)
    expect(r.billCheck.billUsd).toBeCloseTo(360, 6)
    expect(r.billCheck.deltaUsd).toBeCloseTo(0, 6)
    expect(r.billCheck.matched).toBe(true)
    expect(r.billCheck.unsettled).toBe(false)
    const github = r.billCheck.providers.find((p) => p.provider === 'github')!
    expect(github.billUsd).toBeCloseTo(300, 6)
    expect(github.unsettled).toBe(false)
  })

  it('a month with Copilot usage but NO read license SKU is RED "unsettled" (never a silent pass)', async () => {
    const r = (await indexHandler(ev(gfo(), 'month=2026-06'))) as unknown as IndexResp
    expect(r.billCheck.chargebackUsd).toBeCloseTo(50, 6)
    expect(r.billCheck.billUsd).toBeCloseTo(50, 6)
    expect(r.billCheck.unsettled).toBe(true)
    expect(r.billCheck.matched).toBe(false)
    expect(r.billCheck.providers.find((p) => p.provider === 'github')!.unsettled).toBe(true)
  })
})

describe('GET /reports/finance — exempt gap = indicative usage − chargeback', () => {
  it('a seeded exempt org surfaces as visible indicative usage with ZERO chargeback', async () => {
    const r = (await indexHandler(ev(gfo(), 'month=2026-04'))) as unknown as IndexResp
    expect(r.exemptGap.indicativeUsageUsd).toBeCloseTo(70, 6)
    expect(r.exemptGap.chargebackUsd).toBeCloseTo(30, 6)
    expect(r.exemptGap.gapUsd).toBeCloseTo(40, 6)
    expect(r.billCheck.matched).toBe(true)
  })
})

describe('GET /reports/finance — per-CoU chargeback + chargeback-mode vs pool-utilisation gating', () => {
  it('pool-utilisation mode: Copilot pooled net is held back "pending", not folded into chargeable', async () => {
    delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    const r = (await indexHandler(ev(gfo(), 'month=2026-05'))) as unknown as IndexResp
    expect(r.copilot.mode).toBe('pool-utilisation')
    expect(r.copilot.pending).toBe(true)
    const a = couOf(r, 'a')!
    expect(a.anthropicUsd).toBeCloseTo(50, 6)
    expect(a.copilotUsd).toBeCloseTo(300, 6)
    expect(a.copilotPending).toBe(true)
    expect(a.chargeableUsd).toBeCloseTo(50, 6)
    const b = couOf(r, 'b')!
    expect(b.anthropicUsd).toBeCloseTo(10, 6)
    expect(b.copilotUsd).toBeCloseTo(0, 6)
  })

  it('chargeback mode folds the Copilot pooled net into the CoU chargeable total', async () => {
    process.env.NUXT_COPILOT_CHARGEBACK_ENABLED = 'true'
    try {
      const r = (await indexHandler(ev(gfo(), 'month=2026-05'))) as unknown as IndexResp
      expect(r.copilot.mode).toBe('chargeback')
      const a = couOf(r, 'a')!
      expect(a.copilotPending).toBe(false)
      expect(a.chargeableUsd).toBeCloseTo(350, 6)
    } finally {
      delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    }
  })

  it('the region filter narrows the CoU table (convenience only — never a gate relaxation)', async () => {
    const r = (await indexHandler(ev(gfo(), `month=2026-05&region=${regionA}`))) as unknown as IndexResp
    expect(r.cous.map((c) => c.code).sort()).toEqual(['a'])
    expect(r.region).toBe(regionA)
    expect(r.regionName).toBe('Region A')
    expect(r.billCheck.chargebackUsd).toBeCloseTo(360, 6)
  })

  it('ADVISORY unclassifiedWarning (r1-F10): true ONLY when chargeback mode is ON and the window carries unclassified spend — never blocks data', async () => {
    const [{ id: entX }] = await t.client<{ id: string }[]>`
      SELECT id::text AS id FROM provider_enterprise WHERE external_id='ent-x'`
    await t.client`INSERT INTO copilot_pool_bill
        (month, provider_enterprise_id, provider_org_id, cost_owning_unit_id, seats,
         license_net_usd, overage_net_usd, unclassified_net_usd, included_allowance_usd, usage_gross_usd)
      VALUES ('2026-09-01'::date, ${entX}::uuid, ${orgO1}::uuid, ${ccA}::uuid, 4, 200, 100, 55, 400, 500)`
    process.env.NUXT_COPILOT_CHARGEBACK_ENABLED = 'true'
    try {
      const warn = (await indexHandler(ev(gfo(), 'month=2026-09'))) as unknown as IndexResp
      expect(warn.copilot.unclassifiedWarning).toBe(true)
      expect(couOf(warn, 'a')!.chargeableUsd).toBeCloseTo(300, 6)
      const clean = (await indexHandler(ev(gfo(), 'month=2026-05'))) as unknown as IndexResp
      expect(clean.copilot.unclassifiedWarning).toBe(false)
    } finally {
      delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
      await t.client`DELETE FROM copilot_pool_bill WHERE month = '2026-09-01'::date`
    }
    const off = (await indexHandler(ev(gfo(), 'month=2026-05'))) as unknown as IndexResp
    expect(off.copilot.unclassifiedWarning).toBe(false)
  })
})

describe('GET /reports/finance/[couId] — the CoU drill', () => {
  it('chargeback mode: Anthropic per-teammate charges + Copilot per-org pooled lines', async () => {
    process.env.NUXT_COPILOT_CHARGEBACK_ENABLED = 'true'
    try {
      const d = (await drillHandler(ev(gfo(), 'month=2026-05', { couId: ccA }))) as unknown as DrillResp
      expect(d.cou.id).toBe(ccA)
      const byName = new Map(d.anthropicCharges.map((c) => [c.label, c.chargeUsd]))
      expect(byName.get('alice@a.test')).toBeCloseTo(30, 6)
      expect(byName.get('bob@a.test')).toBeCloseTo(20, 6)
      expect(byName.has('evan@a.test')).toBe(false)
      expect(d.anthropicChargeableUsd).toBeCloseTo(50, 6)
      expect(d.copilot.pooledLines).not.toBeNull()
      const octo = d.copilot.pooledLines!.find((l) => l.label === 'Octo Org')!
      expect([octo.licenseUsd, octo.overageUsd, octo.netUsd]).toEqual([200, 100, 300])
      expect(d.copilot.poolUtilisation).toBeNull()
      expect(d.chargeableUsd).toBeCloseTo(350, 6)
    } finally {
      delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    }
  })

  it('pool-utilisation mode: a pool-utilisation card instead of pooled lines (chargeback held back)', async () => {
    delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    const d = (await drillHandler(ev(gfo(), 'month=2026-05', { couId: ccA }))) as unknown as DrillResp
    expect(d.copilot.pooledLines).toBeNull()
    expect(d.copilot.poolUtilisation).not.toBeNull()
    expect(d.copilot.poolUtilisation!.usageGrossUsd).toBeCloseTo(500, 6)
    expect(d.copilot.poolUtilisation!.poolUsd).toBeCloseTo(400, 6)
    expect(d.copilot.chargeableUsd).toBeNull()
    expect(d.chargeableUsd).toBeCloseTo(50, 6)
  })

  it('the project overlay sums back to the Anthropic chargeable headline', async () => {
    const d = (await drillHandler(ev(gfo(), 'month=2026-05', { couId: ccA }))) as unknown as DrillResp
    const sum = d.projectOverlay.reduce((a, r) => a + r.usd, 0)
    expect(sum).toBeCloseTo(d.projectHeadlineUsd, 6)
    expect(d.projectHeadlineUsd).toBeCloseTo(50, 6)
  })
})

describe('GET /reports/finance/[couId] — Overage Drivers (informational, never a charge)', () => {
  it('proportional shares SUM to the paid overage and carry NO charge field', async () => {
    process.env.NUXT_COPILOT_CHARGEBACK_ENABLED = 'true'
    try {
      const d = (await drillHandler(ev(gfo(), 'month=2026-05', { couId: ccA }))) as unknown as DrillResp
      expect(d.overageDrivers).not.toBeNull()
      const od = d.overageDrivers!
      expect(od.overageNetUsd).toBeCloseTo(100, 6)
      expect(od.perSeatShareUsd).toBeCloseTo(100, 6)
      const byName = new Map(od.rows.map((r) => [r.label, r]))
      expect(byName.get('alice@a.test')!.usd).toBeCloseTo(75, 6)
      expect(byName.get('bob@a.test')!.usd).toBeCloseTo(25, 6)
      expect(byName.has('carol@a.test')).toBe(false)
      expect(od.rows.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(od.overageNetUsd, 6)
      for (const r of od.rows) {
        expect(r.spendClass).toBe('indicative')
        expect(r).not.toHaveProperty('chargeUsd')
      }
    } finally {
      delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    }
  })

  it('the Overage Drivers panel is ABSENT in pool-utilisation mode (chargeback gated)', async () => {
    delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    const d = (await drillHandler(ev(gfo(), 'month=2026-05', { couId: ccA }))) as unknown as DrillResp
    expect(d.overageDrivers).toBeNull()
  })

  it('Σexcess=0 → the shares distribute by RAW usage and still SUM to the paid overage (L2 fallback)', async () => {
    process.env.NUXT_COPILOT_CHARGEBACK_ENABLED = 'true'
    try {
      const d = (await drillHandler(ev(gfo(), 'month=2026-07', { couId: ccA }))) as unknown as DrillResp
      const od = d.overageDrivers!
      expect(od.overageNetUsd).toBeCloseTo(80, 6)
      const byName = new Map(od.rows.map((r) => [r.label, r.usd]))
      expect(byName.get('alice@a.test')!).toBeCloseTo((50 / 90) * 80, 6)
      expect(byName.get('bob@a.test')!).toBeCloseTo((40 / 90) * 80, 6)
      expect(od.rows.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(80, 6)
      expect(od.rows.some((r) => r.key === '__unallocated')).toBe(false)
    } finally {
      delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    }
  })

  it('PAID overage but NO usage to distribute → one explicit unallocated row that foots (L2 edge)', async () => {
    process.env.NUXT_COPILOT_CHARGEBACK_ENABLED = 'true'
    try {
      const d = (await drillHandler(ev(gfo(), 'month=2026-08', { couId: ccA }))) as unknown as DrillResp
      const od = d.overageDrivers!
      expect(od.overageNetUsd).toBeCloseTo(60, 6)
      expect(od.rows).toHaveLength(1)
      const [row] = od.rows
      expect(row.key).toBe('__unallocated')
      expect(row.usd).toBeCloseTo(60, 6)
      expect(row.spendClass).toBe('indicative')
      expect(od.rows.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(60, 6)
    } finally {
      delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    }
  })
})

describe('GET /reports/finance/[couId] — unsettled CoU-month (M2)', () => {
  it('chargeback mode: a pooled line with usage but NO read license SKU sets copilot.unsettled', async () => {
    process.env.NUXT_COPILOT_CHARGEBACK_ENABLED = 'true'
    try {
      const d = (await drillHandler(ev(gfo(), 'month=2026-06', { couId: ccA }))) as unknown as DrillResp
      expect(d.copilot.unsettled).toBe(true)
      expect(d.copilot.pooledLines!.some((l) => l.unsettled)).toBe(true)
    } finally {
      delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    }
  })

  it('a fully-settled CoU-month (read license present) does NOT flag unsettled', async () => {
    process.env.NUXT_COPILOT_CHARGEBACK_ENABLED = 'true'
    try {
      const d = (await drillHandler(ev(gfo(), 'month=2026-05', { couId: ccA }))) as unknown as DrillResp
      expect(d.copilot.unsettled).toBe(false)
    } finally {
      delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    }
  })
})

describe('GET /reports/finance — held-back Copilot delta for the pool-utilisation caption (M1)', () => {
  it('pool-utilisation mode: billCheck + exemptGap carry the exact Copilot pooled-net held back from Chargeable', async () => {
    delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    const r = (await indexHandler(ev(gfo(), 'month=2026-05'))) as unknown as IndexResp
    expect(r.copilot.pending).toBe(true)
    expect(r.billCheck.copilotChargebackUsd).toBeCloseTo(300, 6)
    expect(r.exemptGap.copilotChargebackUsd).toBeCloseTo(300, 6)
    expect(r.billCheck.chargebackUsd).toBeCloseTo(360, 6)
  })

  it('the held-back figure equals the CoU table Copilot column (they reconcile against the caption)', async () => {
    delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    const r = (await indexHandler(ev(gfo(), 'month=2026-05'))) as unknown as IndexResp
    const couCopilotTotal = r.cous.reduce((a, c) => a + c.copilotUsd, 0)
    expect(r.billCheck.copilotChargebackUsd).toBeCloseTo(couCopilotTotal, 6)
  })
})

describe('GET /reports/finance/[couId] — quarter mode sums the period (mirrors the index)', () => {
  const Q2 = 'from=2026-04-01&to=2026-06-30'

  it('chargeback mode: the drill Chargeable == the index per-CoU Chargeable over the quarter (430)', async () => {
    process.env.NUXT_COPILOT_CHARGEBACK_ENABLED = 'true'
    try {
      const idx = (await indexHandler(ev(gfo(), Q2))) as unknown as IndexResp
      const drill = (await drillHandler(ev(gfo(), Q2, { couId: ccA }))) as unknown as DrillResp
      const a = couOf(idx, 'a')!
      expect(drill.anthropicChargeableUsd).toBeCloseTo(80, 6)
      expect(a.anthropicUsd).toBeCloseTo(80, 6)
      expect(drill.copilot.licenseNetUsd + drill.copilot.overageNetUsd).toBeCloseTo(350, 6)
      expect(a.copilotUsd).toBeCloseTo(350, 6)
      expect(drill.chargeableUsd).toBeCloseTo(430, 6)
      expect(drill.chargeableUsd).toBeCloseTo(a.chargeableUsd, 6)
      expect(drill.copilot.pooledLines!.filter((l) => l.label === 'Octo Org')).toHaveLength(1)
    } finally {
      delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    }
  })

  it('an UNSETTLED month inside the quarter is NOT masked by a settled month in the same range', async () => {
    process.env.NUXT_COPILOT_CHARGEBACK_ENABLED = 'true'
    try {
      const drill = (await drillHandler(ev(gfo(), Q2, { couId: ccA }))) as unknown as DrillResp
      expect(drill.copilot.unsettled).toBe(true)
    } finally {
      delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    }
  })
})

describe('GET /reports/finance/[couId] — anti-IDOR', () => {
  it('a non-existent CoU uuid → 404 (resolvable id, just absent)', async () => {
    await expect(
      drillHandler(ev(gfo(), 'month=2026-05', { couId: '11111111-1111-4111-8111-111111111111' })),
    ).rejects.toMatchObject({ statusCode: 404 })
  })

  it('a malformed couId → 400', async () => {
    await expect(
      drillHandler(ev(gfo(), 'month=2026-05', { couId: 'not-a-uuid' })),
    ).rejects.toMatchObject({ statusCode: 400 })
  })

  it('a 36-char but non-UUID couId (all dashes) → 400, NOT a 500 on the ::uuid cast (L1)', async () => {
    await expect(
      drillHandler(ev(gfo(), 'month=2026-05', { couId: '-'.repeat(36) })),
    ).rejects.toMatchObject({ statusCode: 400 })
  })
})

describe('GET /reports/export?scope=finance — the ledger (cost-centre × provider × month)', () => {
  it('the ledger CSV rows carry the SAME figures as the per-CoU JSON', async () => {
    process.env.NUXT_COPILOT_CHARGEBACK_ENABLED = 'true'
    try {
      const json = (await indexHandler(ev(gfo(), 'month=2026-05'))) as unknown as IndexResp
      const csv = (await exportHandler(ev(gfo(), 'scope=finance&month=2026-05'))) as unknown as string
      const lines = csv.trim().split('\n')
      expect(lines[0]).toMatch(/^# tokenscope finance ledger/)
      expect(lines[1]).toBe('cost_centre,region,provider,month,charge_usd,chargeback_pending,settling_state,lane,finance_code')
      expect(csv).toMatch(/^a,ra,anthropic,2026-05,50\.00,false,[^,]*,,$/m)
      expect(csv).toMatch(/^a,ra,github,2026-05,200\.00,false,[^,]*,copilot-license,$/m)
      expect(csv).toMatch(/^a,ra,github,2026-05,100\.00,false,[^,]*,copilot-usage,$/m)
      expect(csv).not.toContain('copilot-unclassified')
      expect(csv).toMatch(/^b,rb,anthropic,2026-05,10\.00,false,[^,]*,,$/m)
      const a = couOf(json, 'a')!
      expect(a.anthropicUsd.toFixed(2)).toBe('50.00')
      expect(a.copilotUsd.toFixed(2)).toBe('300.00')
    } finally {
      delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    }
  })

  it('the export inherits the finance gate (a manager is 403)', async () => {
    await expect(
      exportHandler(ev(sess('manager', 'a', regionA), 'scope=finance&month=2026-05')),
    ).rejects.toMatchObject({ statusCode: 403 })
  })
})

describe('GET /reports/finance — settling honesty + homing disclosure', () => {
  it('no finance response contains the banned string "finalised"', async () => {
    process.env.NUXT_COPILOT_CHARGEBACK_ENABLED = 'true'
    try {
      const idx = (await indexHandler(ev(gfo(), 'month=2026-05'))) as unknown as IndexResp
      const drill = (await drillHandler(ev(gfo(), 'month=2026-05', { couId: ccA }))) as unknown as DrillResp
      const csv = (await exportHandler(ev(gfo(), 'scope=finance&month=2026-05'))) as unknown as string
      expect(JSON.stringify(idx).toLowerCase()).not.toContain('finalised')
      expect(JSON.stringify(idx).toLowerCase()).not.toContain('finalized')
      expect(JSON.stringify(drill).toLowerCase()).not.toContain('finalised')
      expect(csv.toLowerCase()).not.toContain('finalised')
    } finally {
      delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    }
  })

  it('every finance surface carries the current-org homing disclosure', async () => {
    const idx = (await indexHandler(ev(gfo(), 'month=2026-05'))) as unknown as IndexResp
    expect(idx.meta).not.toHaveProperty('pointInTimeDims')
    expect(idx.homingNote.toLowerCase()).toContain('current org structure')
  })

  it('Finance defaults to the LAST COMPLETE month when no month is given', async () => {
    const r = (await indexHandler(ev(gfo()))) as unknown as IndexResp
    const now = new Date()
    const lastComplete = (() => {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0))
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
    })()
    expect(r.meta.month).toBe(lastComplete)
  })
})

describe('GET /reports/finance — changed since recorded', () => {
  interface ChangedResp { changedSinceRecorded?: { recordedAt: string; lastLandedAt: string | null; totalDiffUsd: number; units: { code: string | null; thenUsd: number; nowUsd: number; diffUsd: number }[] } | null }

  it('is absent until the recorded month moves, then names the Business Unit, the difference and when', async () => {
    await t.db.transaction((tx) => closeReportingSnapshot(tx, { periodMonth: '2026-04', actorTeammateId: financeElevatedId }))
    try {
      const still = (await indexHandler(ev(gfo(), 'month=2026-04'))) as unknown as ChangedResp
      expect(still.changedSinceRecorded ?? null).toBeNull()

      await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
        VALUES (${bob}::uuid, '2026-04-10'::date, 'claude-code', 500, 500, 25, 'anthropic-analytics-api', false)`
      const moved = (await indexHandler(ev(gfo(), 'month=2026-04'))) as unknown as ChangedResp
      const unitA = moved.changedSinceRecorded?.units.find((u) => u.code === 'a')
      expect(unitA?.diffUsd).toBeCloseTo(25, 2)
      expect(unitA!.nowUsd - unitA!.thenUsd).toBeCloseTo(25, 2)
      expect(moved.changedSinceRecorded?.recordedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
      expect(moved.changedSinceRecorded?.lastLandedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)

      const other = (await indexHandler(ev(gfo(), `month=2026-04&region=${regionB}`))) as unknown as ChangedResp
      expect(other.changedSinceRecorded ?? null).toBeNull()

      const ledger = (await exportHandler(ev(gfo(), 'scope=finance&month=2026-04'))) as unknown as string
      expect(ledger).not.toContain('changed since recorded')
      expect(ledger).not.toContain('recorded_usd')
      const csv = (await exportHandler(ev(gfo(), 'scope=finance&report=changed&month=2026-04'))) as unknown as string
      expect(csv).toContain('# tokenscope finance changed since recorded · month=2026-04')
      expect(csv).toMatch(/business_unit,region,lane,recorded_usd,now_usd,change_usd\n.*,chargeable,.*,25\.00/)
      await expect(exportHandler(ev(sess('manager', 'a', regionA), 'scope=finance&report=changed&month=2026-04'))).rejects.toMatchObject({ statusCode: 403 })

      const range = (await indexHandler(ev(gfo(), 'from=2026-04-01&to=2026-04-30'))) as unknown as ChangedResp
      expect(range.changedSinceRecorded ?? null).toBeNull()
    } finally {
      await t.client`DELETE FROM actual_spend WHERE teammate_id = ${bob}::uuid AND date = '2026-04-10'::date`
      await t.client`DELETE FROM reporting_snapshot WHERE period_month = '2026-04-01'::date`
    }
  })

  it('a month recorded before per-unit figures were kept shows nothing rather than every unit as new', async () => {
    await t.client`INSERT INTO reporting_snapshot (period_month, closed_at, basis, snapshot_version, units_recorded)
      VALUES ('2026-04-01'::date, now(), 'project-homed', 2, false)`
    try {
      const r = (await indexHandler(ev(gfo(), 'month=2026-04'))) as unknown as ChangedResp
      expect(r.changedSinceRecorded ?? null).toBeNull()
    } finally {
      await t.client`DELETE FROM reporting_snapshot WHERE period_month = '2026-04-01'::date`
    }
  })
})
