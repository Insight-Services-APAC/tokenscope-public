// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { injectTestSession } from '../../helpers/auth'
import { grantReportAccess } from '../helpers/report-access'
import type { Session } from '../../../server/utils/auth'
import { PROJECT_AXIS_ROW_CAP } from '../../../server/usage/complete-spend'
import meHandler from '../../../server/api/v1/me/cost-centres.get'
import drillHandler from '../../../server/api/v1/reports/cost-centres/[ccId].get'
import regionDrivers from '../../../server/api/v1/reports/region/drivers.get'
import { BU_LABEL_LOWER } from '../../../shared/reports/vocabulary'

let t: TestDb
let regionId = ''
let ccP = ''
let patId = ''

const now = new Date()
const currentMonth = now.toISOString().slice(0, 7)
const monthStartIso = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString()

const PROJECTS = 52
const TOTAL_CONFIRMED = (PROJECTS * (PROJECTS + 1)) / 2
const PROVISIONAL_USD = 100
const UNTAGGED_USD = 0.5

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
  return e as unknown as Parameters<typeof drillHandler>[0]
}
const evAll = (session: Session, query = '', params: Record<string, string> = {}) =>
  ev(session, query ? `${query}&region=all` : 'region=all', params)

const patSession = (role = 'platform-admin'): Session =>
  ({
    teammateId: patId,
    email: 'pat@p.test',
    displayName: 'Pat',
    role,
    regionId,
    orgPath: 'p',
    issuedAt: new Date().toISOString(),
  }) as unknown as Session

interface DriverRow {
  key: string
  label: string
  usd: number
}
interface DrillResp {
  axis: string
  burnUsd: number
  headlineUsd: number
  denominatorLabel: string
  rows: DriverRow[]
}
interface AcrossResp {
  headlineUsd: number
  rows: DriverRow[]
}
interface MeResp {
  cost_centres: {
    code: string
    mtd_cost_usd: string
    projects: { code: string; mtd_cost_usd: string }[]
    omitted_projects: { count: number; cost_usd: string; dormant_count: number }
  }[]
}

const topProject = `PROJ-P${PROJECTS}`

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url

  await t.client`INSERT INTO region (code, display_name) VALUES ('rp', 'Region P')`
  ;[{ id: regionId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='rp'`
  await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'p'::ltree, 'p', 'Practice P', 'bu', true)`
  ;[{ id: ccP }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='p'`
  await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
    VALUES ('oid-p', 'pat@p.test', 'Pat', ${regionId}::uuid, ${ccP}::uuid, true)`
  ;[{ id: patId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email='pat@p.test'`
  await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${ccP}::uuid, ${patId}::uuid)`
  // why(rbac): grants are keyed on teammate id, not role; patId is used only by patSession(), so the grant widens nothing else.
  await grantReportAccess(t.client, patId)
  await t.client`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
    VALUES (gen_random_uuid(), 'p', ${patId}::uuid, 'claude-code', ${regionId}::uuid, ${ccP}::uuid, 'h', 'P')`
  const [{ id: inst }] = await t.client<{ id: string }[]>`SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${patId}::uuid LIMIT 1`

  const ar = async (
    cost: number,
    key: string,
    projectId: string | null,
    identity: 'confirmed' | 'provisional' = 'confirmed',
    cou: string | null = ccP,
  ) => {
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id, identity_state)
      VALUES (${inst}::uuid, ${patId}::uuid, ${regionId}::uuid, ${ccP}::uuid, ${cou}::uuid, ${projectId}::uuid, 'claude-code', 'claude-sonnet-4-6', 'input', 10, ${cost}, 'tier-1', 'estimated', ${monthStartIso}::timestamptz, ${key}, ${identity})`
  }

  for (let i = 1; i <= PROJECTS; i++) {
    const code = `PROJ-P${i}`
    await t.client`INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
      VALUES (${code}, 'hash-'||${code}, ${code}, 'billable', ${regionId}::uuid, ${ccP}::uuid)`
    const [{ id }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM project WHERE code=${code}`
    await ar(i, `conv-${i}`, id)
    if (i === PROJECTS) await ar(PROVISIONAL_USD, `conv-prov`, id, 'provisional')
  }
  await ar(UNTAGGED_USD, 'conv-untagged', null, 'confirmed', null)

  await buildUsageRollup(t.db)
}, 300_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('the same project shows the SAME total on both surfaces of the scope', () => {
  it('the owner table and the drill’s project axis agree, to the cent', async () => {
    const me = (await meHandler(ev(patSession('developer')))) as unknown as MeResp
    const drill = (await drillHandler(
      ev(patSession(), `month=${currentMonth}&axis=project`, { ccId: ccP }),
    )) as unknown as DrillResp
    const fromTable = me.cost_centres[0]!.projects.find((p) => p.code === topProject)!
    const fromDrill = drill.rows.find((r) => r.label === topProject)!
    expect(fromTable, 'the top project must be on the owner table').toBeDefined()
    expect(fromDrill, 'the top project must be on the drill axis').toBeDefined()
    expect(fromDrill.usd).toBeCloseTo(Number(fromTable.mtd_cost_usd), 6)
    expect(Number(fromTable.mtd_cost_usd)).toBe(PROJECTS)
    expect(fromDrill.usd).toBe(PROJECTS)
  })

  it('the excluded dollar IS on the base lane — the agreement is a rule, not an empty fixture', async () => {
    const drill = (await drillHandler(
      ev(patSession(), `month=${currentMonth}&axis=project`, { ccId: ccP }),
    )) as unknown as DrillResp
    expect(drill.burnUsd).toBe(TOTAL_CONFIRMED)
    expect(drill.headlineUsd).toBe(TOTAL_CONFIRMED)
    const [base] = await t.client<{ usd: string }[]>`
      SELECT COALESCE(SUM(cost_usd), 0)::text AS usd FROM v_complete_usage
       WHERE cost_owning_unit_id = ${ccP}::uuid AND ts_event >= ${monthStartIso}::timestamptz`
    expect(Number(base!.usd)).toBe(TOTAL_CONFIRMED + PROVISIONAL_USD)
    expect(drill.denominatorLabel).toBe(`this ${BU_LABEL_LOWER}'s projects, and burn on none`)
  })

  it('a SCOPE-TOTAL axis does not count it either — one answer on every surface', async () => {
    const across = (await regionDrivers(
      evAll(patSession(), `month=${currentMonth}&axis=project`),
    )) as unknown as AcrossResp
    expect(across.rows.find((r) => r.label === topProject)!.usd).toBe(PROJECTS)
    expect(across.headlineUsd).toBeCloseTo(TOTAL_CONFIRMED + UNTAGGED_USD, 6)
  })
})

describe('the project axis is ranked and capped, and names the tail it folded', () => {
  it('whole-company: top N + ONE remainder row, and the rows still foot to the headline', async () => {
    const across = (await regionDrivers(
      evAll(patSession(), `month=${currentMonth}&axis=project`),
    )) as unknown as AcrossResp
    const remainder = across.rows.filter((r) => r.key === '__all_other_projects__')
    expect(remainder).toHaveLength(1)
    expect(remainder[0]!.label).toBe('(all other — 2 projects)')
    expect(remainder[0]!.usd).toBeCloseTo(3, 6)
    expect(across.rows).toHaveLength(PROJECT_AXIS_ROW_CAP + 2)
    expect(across.rows.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(across.headlineUsd, 6)
  })

  it('the UNTAGGED bucket is never folded into "other projects" — it is not a project', async () => {
    const across = (await regionDrivers(
      evAll(patSession(), `month=${currentMonth}&axis=project`),
    )) as unknown as AcrossResp
    const untagged = across.rows.find((r) => r.label === 'Untagged')
    expect(untagged).toBeDefined()
    expect(untagged!.usd).toBeCloseTo(UNTAGGED_USD, 6)
  })

  it('the cost-centre drill does NOT cap — at one cost centre the list IS the population', async () => {
    const drill = (await drillHandler(
      ev(patSession(), `month=${currentMonth}&axis=project`, { ccId: ccP }),
    )) as unknown as DrillResp
    expect(drill.rows).toHaveLength(PROJECTS)
    expect(drill.rows).not.toHaveLength(PROJECT_AXIS_ROW_CAP + 1)
    expect(drill.rows.map((r) => r.key)).not.toContain('__all_other_projects__')
    expect(drill.rows.some((r) => /all other/.test(r.label))).toBe(false)
    expect(drill.rows.map((r) => r.label)).not.toContain('Untagged')
    const smallest = drill.rows.map((r) => r.usd).sort((a, b) => a - b).slice(0, 2)
    expect(smallest).toEqual([1, 2])
    expect(drill.rows.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(drill.headlineUsd, 6)
    expect(drill.rows.reduce((a, r) => a + (r as DriverRow & { sharePct: number }).sharePct, 0)).toBeCloseTo(1, 6)
  })

  it('the owner table caps SEPARATELY, on its own smaller page, and both still close', async () => {
    const me = (await meHandler(ev(patSession('developer')))) as unknown as MeResp
    const card = me.cost_centres[0]!
    const shown = card.projects.reduce((s, p) => s + Number(p.mtd_cost_usd), 0)
    expect(Number(card.mtd_cost_usd)).toBe(TOTAL_CONFIRMED)
    expect(shown + Number(card.omitted_projects.cost_usd)).toBeCloseTo(TOTAL_CONFIRMED, 6)
    expect(card.omitted_projects.count).toBe(PROJECTS - card.projects.length)
  })
})
