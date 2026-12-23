// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { injectTestSession } from '../../helpers/auth'
import { grantReportAccess } from '../helpers/report-access'
import type { Session } from '../../../server/utils/auth'
import cardsHandler from '../../../server/api/v1/reports/cost-centres/index.get'
import drillHandler from '../../../server/api/v1/reports/cost-centres/[ccId].get'
import exportHandler from '../../../server/api/v1/reports/export.get'
import trendHandler from '../../../server/api/v1/reports/cost-centres/[ccId]/trend.get'
import { BU_LABEL } from '../../../shared/reports/vocabulary'

let t: TestDb
let regionA = ''
let regionB = ''
let ccA = ''
let ccCur = ''
let ccB = ''
let alice = ''
let ownerDev = ''
let devInCc = ''
let projA = ''
let projB = ''
let costCentresElevatedId = ''
// why(rbac): a dedicated teammate for platform-admin; grants are keyed on teammate id, and the shared sess() sentinel also backs this file's 403 cases.

const now = new Date()
const currentMonth = now.toISOString().slice(0, 7)
const currentMonthStartIso = new Date(
  Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
).toISOString()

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
  return e as unknown as Parameters<typeof cardsHandler>[0]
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
  ccA = await mkUnit(regionA, 'a', 'a', true, 'bu', s3RegionARootId)
  await mkUnit(regionA, 'a.team', 'a-team', false, 'team')
  await mkUnit(regionA, 'a.owners', 'a-owners', false, 'team')
  ccCur = await mkUnit(regionA, 'cur', 'cur', true)
  ccB = await mkUnit(regionB, 'b', 'b', true)

  const mkTeammate = async (region: string, path: string, email: string) => {
    const [u] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE region_id=${region}::uuid AND path=${path}::ltree`
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      VALUES ('oid-'||${email}, ${email}, ${email}, ${region}::uuid, ${u!.id}::uuid, true)`
    const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${email}`
    return r!.id
  }
  alice = await mkTeammate(regionA, 'a.team', 'alice@a.test')
  const carol = await mkTeammate(regionA, 'cur', 'carol@a.test')
  const daveNull = await mkTeammate(regionA, 'a.team', 'dave@a.test')
  ownerDev = await mkTeammate(regionA, 'a.owners', 'owner@a.test')
  devInCc = await mkTeammate(regionA, 'a', 'dev-in-cc@a.test')
  const phil = await mkTeammate(regionB, 'b', 'phil@b.test')

  await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${ccA}::uuid, ${ownerDev}::uuid)`

  await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, is_active)
    VALUES ('00000000-0000-0000-0000-000000000009'::uuid, 'oid-caller', 'caller@a.test', 'Caller',
            ${regionA}::uuid, ${s3RegionARootId}::uuid, true)`

  await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, role, is_active)
    VALUES ('oid-finops-elevated', 'finops-elevated@a.test', 'Finops Elevated', ${regionA}::uuid, ${ccA}::uuid, 'platform-admin', true)`
  ;[{ id: costCentresElevatedId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email='finops-elevated@a.test'`
  await grantReportAccess(t.client, costCentresElevatedId)

  await t.client`INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
    VALUES ('PROJ-A', 'hash-a', 'Project A', 'billable', ${regionA}::uuid, ${ccA}::uuid)`
  ;[{ id: projA }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM project WHERE code='PROJ-A'`
  await t.client`INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
    VALUES ('PROJ-CUR', 'hash-cur', 'Project Cur', 'billable', ${regionA}::uuid, ${ccCur}::uuid)`
  const [{ id: projCur }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM project WHERE code='PROJ-CUR'`

  await t.client`INSERT INTO audit_event (event_type, actor_system, payload) VALUES ('seed', 'test', '{}'::jsonb)`
  const [{ id: auditId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM audit_event ORDER BY ts_recorded DESC LIMIT 1`
  await t.client`INSERT INTO allocation (scope_type, scope_id, budget_usd, effective, allocation_kind, audit_event_id)
    VALUES ('project', ${projA}::uuid, 100.00, tstzrange('2020-01-01', NULL, '[)'), 'baseline', ${auditId}::uuid)`
  await t.client`INSERT INTO allocation (scope_type, scope_id, budget_usd, effective, allocation_kind, audit_event_id)
    VALUES ('project', ${projCur}::uuid, 50.00, tstzrange('2020-01-01', NULL, '[)'), 'baseline', ${auditId}::uuid)`

  const mkInstance = async (teammateId: string, region: string, path: string) => {
    const [u] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE region_id=${region}::uuid AND path=${path}::ltree`
    await t.client`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
      VALUES (gen_random_uuid(), 'p', ${teammateId}::uuid, 'claude-code', ${region}::uuid, ${u!.id}::uuid, 'h', 'P')`
    const [r] = await t.client<{ id: string }[]>`SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${teammateId}::uuid LIMIT 1`
    return r!.id
  }
  const aliceInst = await mkInstance(alice, regionA, 'a.team')
  const carolInst = await mkInstance(carol, regionA, 'cur')
  const philInst = await mkInstance(phil, regionB, 'b')

  const ar = async (inst: string, tm: string, region: string, cou: string, model: string, cost: number, day: string, projectId: string | null, tool = 'claude-code') => {
    const [u] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE id=${cou}::uuid`
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES (${inst}::uuid, ${tm}::uuid, ${region}::uuid, ${u!.id}::uuid, ${cou}::uuid, ${projectId}::uuid, ${tool}, ${model}, 'input', 1000, ${cost}, 'tier-1', 'estimated', ${day}::timestamptz, ${'conv-' + tm + day + tool})`
  }
  await ar(aliceInst, alice, regionA, ccA, 'claude-sonnet-4-6', 30, '2026-07-02T00:00:00Z', projA)
  await ar(aliceInst, alice, regionA, ccA, 'claude-opus-4-6', 20, '2026-07-03T00:00:00Z', projA)
  await ar(aliceInst, alice, regionA, ccA, 'claude-sonnet-4-6', 15, '2026-06-05T00:00:00Z', projA)
  await ar(aliceInst, alice, regionA, ccA, 'claude-sonnet-4-6', 11, '2026-05-04T00:00:00Z', projA, 'claude-code')
  await ar(aliceInst, alice, regionA, ccA, 'gpt-5', 5, '2026-05-06T00:00:00Z', projA, 'copilot-cli')
  await t.client`INSERT INTO actual_spend
      (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt, region_id, org_unit_id, cost_owning_unit_id)
    VALUES (${alice}::uuid, '2026-05-05'::date, 'claude-ai', 500, 500, 7, 'anthropic-analytics-api', false, ${regionA}::uuid, ${ccA}::uuid, ${ccA}::uuid)`
  await t.client`INSERT INTO provider_usage_fact
      (source, provider, teammate_id, actor_ref, date, tool, model, cost_type, cost_usd, currency)
    VALUES ('anthropic-analytics-api', 'anthropic', ${alice}::uuid, 'alice@a.test', '2026-05-05'::date, 'claude-ai', 'claude-sonnet-4-6', 'tokens', 7, 'USD')`
  await ar(carolInst, carol, regionA, ccCur, 'claude-sonnet-4-6', 100, currentMonthStartIso, projCur)
  await ar(philInst, phil, regionA, ccA, 'claude-opus-4-6', 90, '2026-07-04T00:00:00Z', projA)

  await t.client`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source)
    VALUES (${daveNull}::uuid, ${regionA}::uuid, (SELECT id FROM org_unit WHERE region_id=${regionA}::uuid AND path='a.team'::ltree), '2026-07-10'::date, 'copilot-cli', 30, 0, 'api-reconciled')`

  await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
    VALUES (${alice}::uuid, '2026-07-06'::date, 'claude-code', 800, 800, 40, 'anthropic-analytics-api', false)`

  await t.client`INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
    VALUES ('PROJ-B', 'hash-b', 'Project B', 'billable', ${regionB}::uuid, ${ccB}::uuid)`
  ;[{ id: projB }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM project WHERE code='PROJ-B'`
  await ar(philInst, phil, regionB, ccB, 'claude-sonnet-4-6', 10, '2026-07-05T00:00:00Z', projB)
  await t.client`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source, project_id)
    VALUES (${phil}::uuid, ${regionB}::uuid, ${ccB}::uuid, '2026-07-06'::date, 'claude-code', 40, 0, 'api-reconciled', ${projB}::uuid)`
  await t.client`INSERT INTO actual_spend
      (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt,
       region_id, org_unit_id, cost_owning_unit_id, dimension_source)
    VALUES (${phil}::uuid, '2026-07-07'::date, 'claude-ai', 100, 100, 7, 'anthropic-analytics-api', false,
       ${regionB}::uuid, ${ccB}::uuid, ${ccB}::uuid, 'ingest-snapshot')`

  await buildUsageRollup(t.db)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

interface Card { id: string; code: string; burnUsd: number; chargeUsd: number; allocationUsd: number; utilisation: number | null; exhaustionDate: string | null; forecast: { projectedUsd: number } | null }
interface CardsResp { cards: Card[]; laneNote: string; meta: { scope: string } }
interface DrillResp {
  cc: { id: string; code: string }
  burnUsd: number
  chargeUsd: number
  copilotChargebackPartialMonth: boolean
  vendor: { claudeUsd: number; copilotUsd: number; otherUsd: number }
  allocationUsd: number
  axis: string; headlineUsd: number; denominatorLabel: string
  rows: { key: string; label: string; usd: number; sharePct: number; spendClass: string }[]
}

const adminA = () => sess('admin', 'a', regionA)
const ccOf = (r: CardsResp, code: string) => r.cards.find((c) => c.code === code)

describe('GET /reports/cost-centres — RBAC scope (owned ∪ subtree cost-owning)', () => {
  it('a pure owner (developer) sees ONLY their owned CC — not a region sibling', async () => {
    const r = (await cardsHandler(ev(sess('developer', 'a.owners', regionA, ownerDev), 'month=2026-07'))) as unknown as CardsResp
    expect(r.cards.map((c) => c.code).sort()).toEqual(['a'])
  })

  it('a manager sees the cost-owning units in their SUBTREE, never another region', async () => {
    const r = (await cardsHandler(ev(sess('manager', 'a', regionA), 'month=2026-07'))) as unknown as CardsResp
    expect(r.cards.map((c) => c.code)).toContain('a')
    expect(r.cards.map((c) => c.code)).not.toContain('b')
    expect(r.cards.map((c) => c.code)).not.toContain('cur')
  })

  it('a region admin sees every cost-owning unit in every region', async () => {
    const r = (await cardsHandler(ev(adminA(), 'month=2026-07'))) as unknown as CardsResp
    expect(r.cards.map((c) => c.code).sort()).toEqual(['a', 'b', 'cur'])
  })

  it('platform-admin sees every cost-owning unit across regions', async () => {
    const r = (await cardsHandler(ev(sess('platform-admin', 'a', regionA, costCentresElevatedId), 'month=2026-07'))) as unknown as CardsResp
    expect(r.cards.map((c) => c.code).sort()).toEqual(['a', 'b', 'cur'])
  })

  it('S3 part (d): a developer with no ownership → 403 (the missing deny arm, not a silent empty list)', async () => {
    await expect(
      cardsHandler(ev(sess('developer', 'a.team', regionA, alice), 'month=2026-07')),
    ).rejects.toMatchObject({ statusCode: 403 })
  })
})

describe('GET /reports/cost-centres/[ccId] — resource-anchored RBAC (anti-IDOR)', () => {
  const drill = (s: Session, ccId: string, query = '') => drillHandler(ev(s, query, { ccId }))

  it('a region admin can drill a CC in their own region and in another', async () => {
    for (const cc of [ccA, ccB]) {
      const r = (await drill(adminA(), cc, 'month=2026-07')) as unknown as DrillResp
      expect(r.cc.id).toBe(cc)
    }
  })

  it('an owner can drill their owned CC (any role)', async () => {
    const r = (await drill(sess('developer', 'a.owners', regionA, ownerDev), ccA, 'month=2026-07')) as unknown as DrillResp
    expect(r.cc.id).toBe(ccA)
  })

  it('anti-IDOR: a manager drilling a FOREIGN-region CC → 403', async () => {
    await expect(drill(sess('manager', 'a', regionA), ccB, 'month=2026-07')).rejects.toMatchObject({ statusCode: 403 })
  })

  it('a non-owner developer drilling a CC → 403 (no region scope, not owned)', async () => {
    await expect(
      drill(sess('developer', 'a.team', regionA, alice), ccA, 'month=2026-07'),
    ).rejects.toMatchObject({ statusCode: 403 })
  })

  it('SCOPE GATE: a developer whose subtree covers the CC but who holds no cost-centre grant → 403', async () => {
    await expect(
      drill(sess('developer', 'a', regionA, devInCc), ccA, 'month=2026-07'),
    ).rejects.toMatchObject({ statusCode: 403 })
  })

  it('a non-existent CC uuid → 403 (S3 part e: folded into the SAME resolving query, not a separate 404)', async () => {
    await expect(
      drill(adminA(), '11111111-1111-4111-8111-111111111111', 'month=2026-07'),
    ).rejects.toMatchObject({ statusCode: 403 })
  })

  it('S3 part (e): a foreign-region CC id and a random unused UUID return the SAME status and body (no existence oracle)', async () => {
    const foreign = await drill(sess('developer', 'a.team', regionA, alice), ccB, 'month=2026-07').catch((e) => e)
    const absent = await drill(
      sess('developer', 'a.team', regionA, alice),
      '22222222-2222-4222-8222-222222222222',
      'month=2026-07',
    ).catch((e) => e)
    expect(foreign.statusCode).toBe(403)
    expect(absent.statusCode).toBe(403)
    expect(foreign.statusCode).toBe(absent.statusCode)
    expect(foreign.data).toEqual(absent.data)
  })
})

describe('GET /reports/cost-centres/[ccId]/trend — BAND 2', () => {
  const trend = (s: Session, ccId: string, query = '') => trendHandler(ev(s, query, { ccId }))

  it('returns the four band payloads over an INCLUSIVE window', async () => {
    const r = (await trend(adminA(), ccA, 'from=2026-07-01&to=2026-07-30')) as unknown as {
      window: { from: string; to: string }
      windowDays: number
      series: unknown[]
      activeTrend: { window: { from: string; to: string }; series: unknown[] }
      usageWeeklyLanes: unknown[]
      perDeveloper: unknown
    }
    expect(r.window).toEqual({ from: '2026-07-01', to: '2026-07-30' })
    expect(r.activeTrend.window).toEqual(r.window)
    expect(Array.isArray(r.series)).toBe(true)
    expect(Array.isArray(r.usageWeeklyLanes)).toBe(true)
    expect(r.perDeveloper).toBeTruthy()
  })

  it('an owner can read their owned centre band (any role)', async () => {
    const r = (await trend(
      sess('developer', 'a.owners', regionA, ownerDev),
      ccA,
      'month=2026-07',
    )) as unknown as { window: { from: string; to: string } }
    expect(r.window.from).toBe('2026-07-01')
  })

  it('anti-IDOR: a manager reading a FOREIGN-region centre → 403, same as the drill', async () => {
    await expect(trend(sess('manager', 'a', regionA), ccB, 'month=2026-07')).rejects.toMatchObject({ statusCode: 403 })
  })

  it('a non-owner developer → 403 (no region scope, not owned)', async () => {
    await expect(
      trend(sess('developer', 'a.team', regionA, alice), ccA, 'month=2026-07'),
    ).rejects.toMatchObject({ statusCode: 403 })
  })

  it('a non-existent centre → the SAME 403, no existence oracle', async () => {
    await expect(
      trend(adminA(), '11111111-1111-4111-8111-111111111111', 'month=2026-07'),
    ).rejects.toMatchObject({ statusCode: 403 })
  })

  it('SCOPE GATE: a developer whose subtree covers the centre but who holds no cost-centre grant → 403', async () => {
    await expect(
      trend(sess('developer', 'a', regionA, devInCc), ccA, 'month=2026-07'),
    ).rejects.toMatchObject({ statusCode: 403 })
  })

  it('a malformed uuid → 400, NOT a 500 from the ::uuid cast', async () => {
    await expect(trend(adminA(), 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')).rejects.toMatchObject({
      statusCode: 400,
    })
  })
})

describe('the burn drill is the §A usage axis — it RECONCILES to the tracker card burn', () => {
  it('the card burn is the PROJECT-CoU usage axis; the NULL-CoU Copilot gap is excluded', async () => {
    const r = (await cardsHandler(ev(adminA(), 'month=2026-07'))) as unknown as CardsResp
    const a = ccOf(r, 'a')!
    expect(a.burnUsd).toBe(140)
    expect(a.allocationUsd).toBe(100)
    expect(r.laneNote).toContain('Business Unit burn is usage on the projects')
  })

  it('the drill burn EQUALS the tracker card burn (same §A lane); the NULL-CoU gap is excluded', async () => {
    const card = ccOf((await cardsHandler(ev(adminA(), 'month=2026-07'))) as unknown as CardsResp, 'a')!
    const d = (await drillHandler(ev(adminA(), 'month=2026-07', { ccId: ccA }))) as unknown as DrillResp
    expect(d.burnUsd).toBe(140)
    expect(d.burnUsd).toBe(card.burnUsd)
    expect(d.headlineUsd).toBe(140)
    expect(d.vendor.claudeUsd).toBe(140)
    expect(d.vendor.copilotUsd).toBe(0)
    expect(d.allocationUsd).toBe(100)
  })

  it('the vendor split classifies a NON-FLAGSHIP surface to its vendor, not to Other', async () => {
    const d = (await drillHandler(ev(adminA(), 'month=2026-05', { ccId: ccA }))) as unknown as DrillResp
    expect(d.vendor.claudeUsd).toBe(18)
    expect(d.vendor.copilotUsd).toBe(5)
    expect(d.vendor.otherUsd).toBe(0)
    expect(d.vendor.claudeUsd + d.vendor.copilotUsd + d.vendor.otherUsd).toBe(d.burnUsd)
  })

  it("a spender who sits elsewhere still appears in the burn drill of their project's unit", async () => {
    const d = (await drillHandler(ev(adminA(), 'month=2026-07&axis=teammate', { ccId: ccA }))) as unknown as DrillResp
    const phil = d.rows.find((r) => r.label === 'phil@b.test')
    expect(phil).toBeDefined()
    expect(phil!.usd).toBe(90)
    expect(d.rows[0]!.label).toBe('phil@b.test')
  })
})

describe('the per-CC §B chargeUsd is the bill lane, kept SEPARATE from the §A burn', () => {
  it('ccA carries a chargeUsd (Anthropic bill homed by teammate) distinct from its burn', async () => {
    delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    const r = (await cardsHandler(ev(adminA(), 'month=2026-07'))) as unknown as CardsResp
    const a = ccOf(r, 'a')!
    expect(a.burnUsd).toBe(140)
    expect(a.chargeUsd).toBe(40)
    expect(ccOf(r, 'cur')!.chargeUsd).toBe(0)

    const d = (await drillHandler(ev(adminA(), 'month=2026-07', { ccId: ccA }))) as unknown as DrillResp
    expect(d.chargeUsd).toBe(a.chargeUsd)
    expect(d.burnUsd).toBe(140)
    expect(d.chargeUsd).not.toBe(d.burnUsd)
  })
})

describe('the two on-track mechanics are DISTINCT (budget DATE ≠ run-rate $)', () => {
  it('a current-month card carries a run-rate dollar AND a budget-exhaustion date', async () => {
    const r = (await cardsHandler(ev(adminA(), `month=${currentMonth}`))) as unknown as CardsResp
    const cur = ccOf(r, 'cur')!
    expect(cur.forecast).not.toBeNull()
    expect(typeof cur.forecast!.projectedUsd).toBe('number')
    expect(cur.exhaustionDate).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(String(cur.forecast!.projectedUsd)).not.toBe(cur.exhaustionDate)
  })
})

describe('GET /reports/cost-centres/[ccId] — burn drivers sum-back = headline (every axis)', () => {
  const axes = ['teammate', 'model'] as const
  for (const axis of axes) {
    it(`axis=${axis}: Σ rows = burn headline`, async () => {
      const d = (await drillHandler(ev(adminA(), `month=2026-07&axis=${axis}`, { ccId: ccA }))) as unknown as DrillResp
      const sum = d.rows.reduce((a, r) => a + r.usd, 0)
      expect(sum).toBeCloseTo(d.headlineUsd, 6)
      expect(d.headlineUsd).toBe(140)
      expect(d.denominatorLabel).toBe(`${BU_LABEL} burn`)
      const shareSum = d.rows.reduce((a, r) => a + r.sharePct, 0)
      expect(shareSum).toBeCloseTo(1, 6)
    })
  }

  it('teammate axis: every §A row is `indicative` (a usage $, never a per-user charge)', async () => {
    const d = (await drillHandler(ev(adminA(), 'month=2026-07&axis=teammate', { ccId: ccA }))) as unknown as DrillResp
    expect(d.rows.every((r) => r.spendClass === 'indicative')).toBe(true)
    const aliceRow = d.rows.find((r) => r.label === 'alice@a.test')!
    expect(aliceRow.usd).toBe(50)
  })

  it('model axis: the model buckets (sonnet + opus) sum back to the burn', async () => {
    const d = (await drillHandler(ev(adminA(), 'month=2026-07&axis=model', { ccId: ccA }))) as unknown as DrillResp
    const opus = d.rows.find((r) => r.label === 'claude-opus-4-6')!
    const sonnet = d.rows.find((r) => r.label === 'claude-sonnet-4-6')!
    expect(opus.usd).toBe(110)
    expect(sonnet.usd).toBe(30)
    expect(opus.usd + sonnet.usd).toBe(140)
  })
})

describe('the PROJECT drill axis is clamped on the PROJECT’s cost centre, not the usage row’s', () => {
  const finops = () => sess('platform-admin', 'a', regionA, costCentresElevatedId)
  const projectDrill = () =>
    drillHandler(ev(finops(), 'month=2026-07&axis=project', { ccId: ccB })) as unknown as Promise<DrillResp>

  it('KEEPS arm-2 spend on the axis — the clamp this axis exists to get right', async () => {
    const d = await projectDrill()
    const row = d.rows.find((r) => r.label === 'Project B')
    expect(row, 'the cost centre’s own project must be on its project axis').toBeDefined()
    expect(row!.usd).toBe(50)
  })

  it('SURFACES arm 3 as "Not on a project" — its own row, never merged into a project', async () => {
    const d = await projectDrill()
    expect(d.burnUsd).toBe(17)
    const noProject = d.rows.find((r) => r.label === 'Not on a project')
    expect(noProject, 'arm-3 money must be visible, not silently dropped').toBeDefined()
    expect(noProject!.usd).toBe(7)
    expect('budgetUsd' in noProject!).toBe(false)
    expect(d.rows.find((r) => r.label === 'Project B')!.usd).toBe(50)
    expect(d.headlineUsd).toBe(57)
  })

  it('the project axis rows sum back to their OWN headline, and say which denominator that is', async () => {
    const d = await projectDrill()
    expect(d.rows.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(d.headlineUsd, 6)
    expect(d.rows.reduce((a, r) => a + r.sharePct, 0)).toBeCloseTo(1, 6)
    expect(d.denominatorLabel).toBe(`this ${BU_LABEL}'s projects, and burn on none`)
    expect(d.headlineUsd).not.toBe(d.burnUsd)
  })

  it('does not leak a project led by ANOTHER cost centre', async () => {
    const d = await projectDrill()
    expect(d.rows.map((r) => r.label)).toEqual(['Project B', 'Not on a project'])
    expect(d.rows.some((r) => r.label === 'Project A')).toBe(false)
  })

  it('ccA’s project axis carries its own project at the SAME figure the burn axes foot to', async () => {
    const d = (await drillHandler(
      ev(adminA(), 'month=2026-07&axis=project', { ccId: ccA }),
    )) as unknown as DrillResp
    expect(d.rows.map((r) => r.label)).toEqual(['Project A'])
    expect(d.rows[0]!.usd).toBe(140)
    expect(d.headlineUsd).toBe(140)
    expect(d.burnUsd).toBe(140)
  })

  it('the drivers CSV export carries the project axis byte-identically', async () => {
    const json = await projectDrill()
    const csv = (await exportHandler(
      ev(finops(), `scope=cost-centre&report=drivers&cc=${ccB}&axis=project&month=2026-07`),
    )) as unknown as string
    expect(csv).toContain('Project B,50.00,87.7,indicative')
    expect(csv).toContain(
      'Not on a project (chat and agent usage that cannot be put on a project),7.00,12.3,indicative',
    )
    expect(json.rows[0]!.usd).toBe(50)
  })
})

describe('GET /reports/cost-centres — month-boundary invariance', () => {
  it('Σ per-month (June + July) burn = the unbounded total over the range for ccA', async () => {
    const june = ccOf((await cardsHandler(ev(adminA(), 'month=2026-06'))) as unknown as CardsResp, 'a')!
    const july = ccOf((await cardsHandler(ev(adminA(), 'month=2026-07'))) as unknown as CardsResp, 'a')!
    expect(june.burnUsd).toBe(15)
    expect(july.burnUsd).toBe(140)
    const [{ total }] = await t.client<{ total: string }[]>`
      SELECT COALESCE(SUM(cost_usd), 0)::text AS total FROM v_complete_usage
      WHERE cost_owning_unit_id = ${ccA}::uuid
        AND ts_event >= '2026-06-01T00:00:00Z'::timestamptz
        AND ts_event <  '2026-08-01T00:00:00Z'::timestamptz`
    expect(june.burnUsd + july.burnUsd).toBe(Number(total))
    expect(Number(total)).toBe(155)
  })
})

describe('GET /reports/cost-centres/[ccId] — range/quarter mode reconciles to the tracker', () => {
  const RANGE = 'from=2026-06-01&to=2026-07-31'

  it('the drill burn EQUALS the range-windowed tracker card burn (June 15 + July 140 = 155)', async () => {
    const card = ccOf((await cardsHandler(ev(adminA(), RANGE))) as unknown as CardsResp, 'a')!
    const d = (await drillHandler(ev(adminA(), RANGE, { ccId: ccA }))) as unknown as DrillResp
    expect(card.burnUsd).toBe(155)
    expect(d.burnUsd).toBe(155)
    expect(d.burnUsd).toBe(card.burnUsd)
    expect(d.headlineUsd).toBe(155)
  })

  it('the placement-moved spender is still present in the range drill + drivers foot to the range burn', async () => {
    const d = (await drillHandler(ev(adminA(), `${RANGE}&axis=teammate`, { ccId: ccA }))) as unknown as DrillResp
    const phil = d.rows.find((r) => r.label === 'phil@b.test')
    expect(phil).toBeDefined()
    expect(phil!.usd).toBe(90)
    expect(d.rows.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(155, 6)
  })
})

describe('GET /reports/export?scope=cost-centre — byte-identical to the screen figures', () => {
  it('the CC-grid CSV rows carry the SAME burn/allocation/mechanics as the JSON', async () => {
    const json = (await cardsHandler(ev(adminA(), 'month=2026-07'))) as unknown as CardsResp
    const csv = (await exportHandler(ev(adminA(), 'scope=cost-centre&report=cards&month=2026-07'))) as unknown as string
    const lines = csv.trim().split('\n')
    expect(lines[0]).toMatch(/^# tokenscope business-units/)
    expect(lines[1]).toBe('cost_centre,region,burn_usd,charge_usd,allocation_usd,utilisation_pct,exhaustion_date,projected_month_end_usd')
    const byBurn = new Map<string, string[]>()
    for (const line of lines.slice(2)) {
      const cols = line.split(',')
      byBurn.set(cols[2]!, cols)
    }
    const a = json.cards.find((c) => c.code === 'a')!
    const row = byBurn.get(a.burnUsd.toFixed(2))!
    expect(row).toBeDefined()
    expect(row[2]).toBe('140.00')
    expect(row[3]).toBe('40.00')
    expect(row[4]).toBe('100.00')
    expect(row[5]).toBe('140.0')
  })

  it('the burn-drivers CSV rows carry the SAME spend + share as the JSON endpoint', async () => {
    const json = (await drillHandler(ev(adminA(), 'month=2026-07&axis=teammate', { ccId: ccA }))) as unknown as DrillResp
    const csv = (await exportHandler(ev(adminA(), `scope=cost-centre&report=drivers&cc=${ccA}&axis=teammate&month=2026-07`))) as unknown as string
    const lines = csv.trim().split('\n')
    expect(lines[0]).toMatch(/^# tokenscope business-unit drivers/)
    expect(lines[1]).toBe('driver,spend_usd,share_pct,spend_class,otel_emitted_usd,api_reconciled_usd,provider_usage_usd,surface_mix,wbs_code,project_type')
    const csvByLabel = new Map<string, { usd: number; share: number; klass: string }>()
    for (const line of lines.slice(2)) {
      const [label, usd, share, klass] = line.split(',')
      csvByLabel.set(label!, { usd: Number(usd), share: Number(share), klass: klass! })
    }
    for (const r of json.rows) {
      const c = csvByLabel.get(r.label)!
      expect(c).toBeDefined()
      expect(c.usd).toBe(Number(r.usd.toFixed(2)))
      expect(c.share).toBe(Number((r.sharePct * 100).toFixed(1)))
      expect(c.klass).toBe(r.spendClass)
    }
    expect(csv).toContain('phil@b.test,90.00,64.3,indicative')
  })

  it('the export inherits the drill anti-IDOR gate (a manager, foreign-region CC → 403)', async () => {
    await expect(
      exportHandler(ev(sess('manager', 'a', regionA), `scope=cost-centre&report=drivers&cc=${ccB}&axis=teammate&month=2026-07`)),
    ).rejects.toMatchObject({ statusCode: 403 })
  })

  it('in RANGE mode the drivers CSV windows the SAME range as the drill (byte-identical)', async () => {
    const RANGE = 'from=2026-06-01&to=2026-07-31'
    const json = (await drillHandler(ev(adminA(), `${RANGE}&axis=teammate`, { ccId: ccA }))) as unknown as DrillResp
    const csv = (await exportHandler(ev(adminA(), `scope=cost-centre&report=drivers&cc=${ccA}&axis=teammate&${RANGE}`))) as unknown as string
    const lines = csv.trim().split('\n')
    const csvByLabel = new Map<string, { usd: number; share: number }>()
    for (const line of lines.slice(2)) {
      const [label, usd, share] = line.split(',')
      csvByLabel.set(label!, { usd: Number(usd), share: Number(share) })
    }
    for (const r of json.rows) {
      const c = csvByLabel.get(r.label)!
      expect(c).toBeDefined()
      expect(c.usd).toBe(Number(r.usd.toFixed(2)))
      expect(c.share).toBe(Number((r.sharePct * 100).toFixed(1)))
    }
    expect(csv).toContain('phil@b.test,90.00,')
    expect(json.headlineUsd).toBe(155)
  })
})
