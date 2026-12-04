// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { injectTestSession } from '../../helpers/auth'
import { grantReportAccess } from '../helpers/report-access'
import type { Session } from '../../../server/utils/auth'
import regionDrivers from '../../../server/api/v1/reports/region/drivers.get'
import ccDrillHandler from '../../../server/api/v1/reports/cost-centres/[ccId].get'
import type { DriverRow } from '../../../shared/reports/types'

let t: TestDb
let regionA = ''
let unitA = ''
let alice = ''
let bob = ''
let carol = ''
let instAlice = ''
let instCarol = ''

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
  return e as unknown as Parameters<typeof regionDrivers>[0]
}
const evAll = (session: Session, query = '', params: Record<string, string> = {}) =>
  ev(session, query ? `${query}&region=all` : 'region=all', params)

const gfo = (): Session =>
  ({ teammateId: '00000000-0000-0000-0000-000000000009', email: 'x@x.test', displayName: 'X', role: 'platform-admin', regionId: regionA, orgPath: 'a', issuedAt: new Date().toISOString() } as unknown as Session)

const cents = (n: number) => Math.round(n * 100)
const isoDay = (d: Date) => d.toISOString().slice(0, 10)
const RANGE = `from=${isoDay(new Date(Date.now() - 300 * 86_400_000))}&to=${isoDay(new Date(Date.now() + 5 * 86_400_000))}`

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url

  await t.client`INSERT INTO region (code, display_name) VALUES ('dtba', 'DTB Region A')`
  ;[{ id: regionA }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='dtba'`

  await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionA}::uuid, 'dtba'::ltree, 'dtba', 'DTBA', 'bu', true)`
  ;[{ id: unitA }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='dtba'`

  const mkTeammate = async (email: string) => {
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      VALUES ('oid-'||${email}, ${email}, ${email}, ${regionA}::uuid, ${unitA}::uuid, true)`
    const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${email}`
    return r!.id
  }
  alice = await mkTeammate('dtb-alice@x.test')
  bob = await mkTeammate('dtb-bob@x.test')
  carol = await mkTeammate('dtb-carol@x.test')

  // why(rbac): grants are keyed on teammate id, not role; no other persona in this file uses this id, so the grant widens nothing else.
  await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, is_active)
    VALUES ('00000000-0000-0000-0000-000000000009'::uuid, 'oid-dtb-finops', 'dtb-finops@x.test', 'DTB Finops', ${regionA}::uuid, ${unitA}::uuid, true)`
  await grantReportAccess(t.client, '00000000-0000-0000-0000-000000000009')

  const mkInstance = async (teammate: string) => {
    await t.client`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
      VALUES (gen_random_uuid(), 'p-'||${teammate}, ${teammate}::uuid, 'claude-code', ${regionA}::uuid, ${unitA}::uuid, 'h', 'P')`
    const [r] = await t.client<{ id: string }[]>`SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${teammate}::uuid LIMIT 1`
    return r!.id
  }
  instAlice = await mkInstance(alice)
  instCarol = await mkInstance(carol)

  await t.client`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${instAlice}::uuid, ${alice}::uuid, ${regionA}::uuid, ${unitA}::uuid, ${unitA}::uuid,
            'claude-code', 'claude-sonnet-4-6', 'input', 1000, 20, 'tier-1', 'estimated', now(), 'conv-dtb-alice-cc')`
  await t.client`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${instAlice}::uuid, ${alice}::uuid, ${regionA}::uuid, ${unitA}::uuid, NULL,
            'copilot-cli', 'gpt-copilot', 'input', 1000, 5, 'tier-1', 'estimated', now(), 'conv-dtb-alice-cp')`
  await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source,
      region_id, org_unit_id, cost_owning_unit_id, dimension_source)
    VALUES (${alice}::uuid, current_date, 'claude-ai', 500, 500, 8, 'anthropic-analytics-api',
      ${regionA}::uuid, ${unitA}::uuid, ${unitA}::uuid, 'ingest-snapshot')`

  await t.client`INSERT INTO reconciliation_record
      (teammate_id, provider, enterprise_ref, period_date, category, scope, region_id, org_unit_id, cost_owning_unit_id,
       actual_qty, actual_unit_type, actual_usd, otel_attributed_usd, delta_usd, spend_class, disposition, status)
    VALUES (${bob}::uuid, 'github', 'ent-dtb', current_date, 'copilot_coding_agent', 'teammate',
      ${regionA}::uuid, ${unitA}::uuid, NULL,
      '10', 'ai-credits', '30.00', '0', '30.00', 'indicative', 'ingest_only', 'proposed')`

  await t.client`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${instCarol}::uuid, ${carol}::uuid, ${regionA}::uuid, ${unitA}::uuid, NULL,
            'copilot-cli', 'gpt-copilot', 'input', 1000, 15, 'tier-1', 'estimated', now(), 'conv-dtb-carol-cp')`
  await buildUsageRollup(t.db)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

interface DriversResp {
  headlineUsd: number
  rows: DriverRow[]
}

function findRow(rows: DriverRow[], label: string): DriverRow {
  const row = rows.find((r) => r.label === label)
  if (!row) throw new Error(`row not found: ${label}`)
  return row
}

describe('teammate driver rows — surface + provenance breakdown (Across)', () => {
  it('surfaceBreakdown: exact per-surface amounts, registry labels, Σ segments === row usd', async () => {
    const r = (await regionDrivers(evAll(gfo(), `${RANGE}&axis=teammate`))) as unknown as DriversResp
    const aliceRow = findRow(r.rows, 'dtb-alice@x.test')
    expect(cents(aliceRow.usd)).toBe(cents(33))
    expect(aliceRow.surfaceBreakdown).toBeDefined()
    const segSum = aliceRow.surfaceBreakdown!.reduce((a, s) => a + s.usd, 0)
    expect(cents(segSum)).toBe(cents(aliceRow.usd))
    const byLane = new Map(aliceRow.surfaceBreakdown!.map((s) => [s.lane, s]))
    expect(cents(byLane.get('claude')!.usd)).toBe(cents(20))
    expect(byLane.get('claude')!.label).toBe('Claude Code')
    expect(cents(byLane.get('claude-ai')!.usd)).toBe(cents(8))
    expect(byLane.get('claude-ai')!.label).toBe('Claude Chat')
    expect(cents(byLane.get('copilot')!.usd)).toBe(cents(5))
  })

  it('provenanceBreakdown: a blended row carries BOTH provenances, summing to the row total', async () => {
    const r = (await regionDrivers(evAll(gfo(), `${RANGE}&axis=teammate`))) as unknown as DriversResp
    const aliceRow = findRow(r.rows, 'dtb-alice@x.test')
    expect(aliceRow.provenanceBreakdown).toBeDefined()
    const byProv = new Map(aliceRow.provenanceBreakdown!.map((p) => [p.provenance, p.usd]))
    expect(cents(byProv.get('otel-emitted')!)).toBe(cents(20 + 5))
    expect(cents(byProv.get('provider-usage')!)).toBe(cents(8))
    const provSum = aliceRow.provenanceBreakdown!.reduce((a, p) => a + p.usd, 0)
    expect(cents(provSum)).toBe(cents(aliceRow.usd))
  })

  it('pooled-usage gate: copilot-cli-only (pre-existing) AND copilot-agent-only (widened, mig-0101) both read pooled', async () => {
    const r = (await regionDrivers(evAll(gfo(), `${RANGE}&axis=teammate`))) as unknown as DriversResp
    const carolRow = findRow(r.rows, 'dtb-carol@x.test')
    expect(carolRow.spendClass).toBe('pooled-usage')
    expect(carolRow.indicativeReason).toBeUndefined()
    const bobRow = findRow(r.rows, 'dtb-bob@x.test')
    expect(bobRow.spendClass).toBe('pooled-usage')
    expect(cents(bobRow.usd)).toBe(cents(30))
    const aliceRow = findRow(r.rows, 'dtb-alice@x.test')
    expect(aliceRow.spendClass).toBe('indicative')
    expect(aliceRow.indicativeReason).toBe('usage-not-yet-billed')
  })

  it('the whole-scope headline still sums back exactly (requirement 3 conservation)', async () => {
    const r = (await regionDrivers(evAll(gfo(), `${RANGE}&axis=teammate`))) as unknown as DriversResp
    const sum = r.rows.reduce((a, x) => a + x.usd, 0)
    expect(cents(sum)).toBe(cents(r.headlineUsd))
    expect(cents(r.headlineUsd)).toBe(cents(33 + 30 + 15))
  })
})

describe('teammate driver rows — surface + provenance breakdown (Regional)', () => {
  it('mirrors the Across shape, region-clamped', async () => {
    const r = (await regionDrivers(ev(gfo(), `${RANGE}&axis=teammate`))) as unknown as DriversResp
    const aliceRow = findRow(r.rows, 'dtb-alice@x.test')
    expect(aliceRow.surfaceBreakdown).toBeDefined()
    const segSum = aliceRow.surfaceBreakdown!.reduce((a, s) => a + s.usd, 0)
    expect(cents(segSum)).toBe(cents(aliceRow.usd))
    expect(findRow(r.rows, 'dtb-bob@x.test').spendClass).toBe('pooled-usage')
  })
})

describe('teammate driver rows — surface breakdown (Cost-Centre)', () => {
  it('a CC-homed teammate keeps its Claude surface breakdown (Copilot pooled rows are structurally out of scope)', async () => {
    const r = (await ccDrillHandler(ev(gfo(), `${RANGE}&axis=teammate`, { ccId: unitA }))) as unknown as DriversResp
    const aliceRow = findRow(r.rows, 'dtb-alice@x.test')
    expect(cents(aliceRow.usd)).toBe(cents(28))
    const segSum = aliceRow.surfaceBreakdown!.reduce((a, s) => a + s.usd, 0)
    expect(cents(segSum)).toBe(cents(28))
    expect(aliceRow.surfaceBreakdown!.some((s) => s.lane === 'copilot')).toBe(false)
  })
})
