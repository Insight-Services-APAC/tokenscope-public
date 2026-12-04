// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { injectTestSession } from '../../helpers/auth'
import { grantReportAccess } from '../helpers/report-access'
import type { Session } from '../../../server/utils/auth'
import acrossHandler from '../../../server/api/v1/reports/region/index.get'
import { loadEvidenceRows } from '../../../server/reconciliation/placement-check-read'
import { closeReportingSnapshot } from '../../../server/governance/reporting-snapshot'
import { computeUnhomedCauses } from '../../../server/usage/unhomed-causes'

const REGION_ID = '9a1e0000-0000-4000-8000-000000000001'
const BU_ID = '9a1e0000-0000-4000-8000-000000000002'
const PLAIN_TEAM_ID = '9a1e0000-0000-4000-8000-000000000003'
const ALICE_ID = '9a1e0000-0000-4000-8000-000000000004'
const CAROL_ID = '9a1e0000-0000-4000-8000-000000000005'
const ADMIN_ID = '9a1e0000-0000-4000-8000-000000000006'
const ALICE_INSTANCE_ID = '9a1e0000-0000-4000-8000-000000000007'

const cents = (n: number) => Math.round(n * 100)

const PINNED_NOW = '2026-11-18T07:30:00.000Z'

async function withPinnedClock<T>(run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(PINNED_NOW))
  try {
    return await run()
  } finally {
    vi.useRealTimers()
  }
}

let t: TestDb

const ev = (session: Session, query: string) => {
  const url = `/x?${query}`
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
const admin = (): Session =>
  ({ teammateId: ADMIN_ID, email: 'admin@a.test', displayName: 'Admin', role: 'platform-admin', regionId: REGION_ID, orgPath: 'a', issuedAt: new Date().toISOString() } as unknown as Session)

interface AcrossResp {
  kpis: { chargeMomDeltaPct: number | null }
  regionCards: { displayName: string; anthropicChargeableUsd: number }[]
}

const injectNullToolRow = async (view: string, unionRow: string) => {
  const [row] = await t.client<{ def: string }[]>`SELECT pg_get_viewdef(${view}::regclass, true) AS def`
  await t.client.unsafe(
    `CREATE OR REPLACE VIEW ${view} WITH (security_invoker = true) AS
     SELECT * FROM (${row!.def.replace(/;\s*$/, '')}) base
     UNION ALL ${unionRow}`,
  )
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url

  await t.client`INSERT INTO region (id, code, display_name) VALUES (${REGION_ID}::uuid, 'ra', 'Region A')`
  await t.client`INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${BU_ID}::uuid, ${REGION_ID}::uuid, 'a'::ltree, 'a', 'Practice A', 'bu', true)`
  await t.client`INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${PLAIN_TEAM_ID}::uuid, ${REGION_ID}::uuid, 'z'::ltree, 'z', 'Plain team', 'team', false)`

  const mkTeammate = async (id: string, email: string, unit: string, role = 'developer') => {
    await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role, is_active)
      VALUES (${id}::uuid, 'oid-'||${email}, ${email}, ${email}, ${REGION_ID}::uuid, ${unit}::uuid, ${role}, true)`
  }
  await mkTeammate(ALICE_ID, 'alice@a.test', BU_ID)
  await mkTeammate(CAROL_ID, 'carol@a.test', PLAIN_TEAM_ID)
  await mkTeammate(ADMIN_ID, 'admin@a.test', BU_ID, 'platform-admin')
  await grantReportAccess(t.client, ADMIN_ID)

  await t.client`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
    VALUES (${ALICE_INSTANCE_ID}::uuid, 'p', ${ALICE_ID}::uuid, 'claude-code', ${REGION_ID}::uuid, ${BU_ID}::uuid, 'h', 'P')`
  await t.client`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${ALICE_INSTANCE_ID}::uuid, ${ALICE_ID}::uuid, ${REGION_ID}::uuid, ${BU_ID}::uuid, NULL::uuid, 'claude-code', 'claude-sonnet-4-6', 'input', 1000, 10, 'tier-1', 'estimated', '2026-07-02T00:00:00Z'::timestamptz, 'conv-alice-july')`
  const spend = async (day: string, cost: number) => {
    await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
      VALUES (${ALICE_ID}::uuid, ${day}::date, 'claude-code', 100, 100, ${cost}, 'anthropic-analytics-api', false)`
  }
  await spend('2026-07-01', 12)
  await spend('2026-06-10', 8)
  await buildUsageRollup(t.db)

  await injectNullToolRow(
    'v_finance_chargeback_month',
    `SELECT '${BU_ID}'::uuid, '${REGION_ID}'::uuid, NULL::text, DATE '2026-07-01', 3::numeric
     UNION ALL SELECT '${BU_ID}'::uuid, '${REGION_ID}'::uuid, NULL::text, DATE '2026-06-01', 4::numeric
     UNION ALL SELECT NULL::uuid, '${REGION_ID}'::uuid, NULL::text, DATE '2026-05-01', 3.21::numeric`,
  )
  await injectNullToolRow(
    'v_finance_bill_chargeback',
    `SELECT '${CAROL_ID}'::uuid, DATE '2026-05-08', NULL::text, NULL::uuid, '${REGION_ID}'::uuid, 3.21::numeric, 0::numeric`,
  )

  const [{ id: cycleId }] = await t.client<{ id: string }[]>`INSERT INTO placement_check_cycle DEFAULT VALUES RETURNING id::text AS id`
  await t.client`INSERT INTO placement_evidence (teammate_id, gathered_at, cycle_id, lookup, attributes, chain, walk_end)
    VALUES (${CAROL_ID}::uuid, now(), ${cycleId}::uuid, 'oid', '{}'::jsonb,
            ${JSON.stringify([{ oid: 'oid-carol@a.test', name: 'Carol', email: null }])}::jsonb, 'top-of-chart')`
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('a NULL-tool chargeback row never vanishes from the reads that sum the Anthropic lane', () => {
  it('across regions: the region card anthropicChargeableUsd counts a NULL-tool month row', async () => {
    const r = (await withPinnedClock(() => acrossHandler(ev(admin(), 'month=2026-07&region=all')))) as unknown as AcrossResp
    const card = r.regionCards.find((c) => c.displayName === 'Region A')!
    expect(cents(card.anthropicChargeableUsd)).toBe(cents(12 + 3))
  })

  it('kpis: the previous-month chargeback behind chargeMomDeltaPct counts a NULL-tool month row', async () => {
    const r = (await withPinnedClock(() => acrossHandler(ev(admin(), 'month=2026-07&region=all')))) as unknown as AcrossResp
    expect(r.kpis.chargeMomDeltaPct).toBeCloseTo((12 - (8 + 4)) / (8 + 4), 6)
  })

  it('placement check: the 30-day spend evidence counts a NULL-tool bill row', async () => {
    const rows = await loadEvidenceRows(t.db, { today: '2026-05-20' })
    const carol = rows.find((x) => x.teammateId === CAROL_ID)!
    expect(cents(carol.spend30d)).toBe(cents(3.21))
  })

  it('reporting snapshot: the closed chargeable figure counts a NULL-tool month row', async () => {
    const { snapshot } = await t.db.transaction((tx) =>
      closeReportingSnapshot(tx, { periodMonth: '2026-06', actorTeammateId: ADMIN_ID }),
    )
    expect(cents(snapshot.chargeableUsd)).toBe(cents(8 + 4))
  })

  it('unhomed causes: the authoritative unhomed total counts a NULL-tool month row', async () => {
    const r = await computeUnhomedCauses(
      t.db,
      { startIso: '2026-05-01T00:00:00.000Z', endIso: '2026-06-01T00:00:00.000Z' },
      '2026-05',
    )
    expect(r.unhomedUsd).toBe('3.210000')
    expect(r.chargeableUsd).toBe('3.210000')
  })

  it('unhomed causes: a NULL-tool unhomed bill row lands in a cause bucket and the split reconciles', async () => {
    const r = await computeUnhomedCauses(
      t.db,
      { startIso: '2026-05-01T00:00:00.000Z', endIso: '2026-06-01T00:00:00.000Z' },
      '2026-05',
    )
    expect(r.causes.find((c) => c.cause === 'no-cost-owning-ancestor')!.usd).toBe('3.210000')
    expect(r.residualUsd).toBe('0.000000')
    expect(r.reconciles).toBe(true)
  })
})
