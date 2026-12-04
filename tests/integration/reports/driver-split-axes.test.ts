// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { injectTestSession } from '../../helpers/auth'
import { grantReportAccess } from '../helpers/report-access'
import type { Session } from '../../../server/utils/auth'
import regionDrivers from '../../../server/api/v1/reports/region/drivers.get'
import ccDrillHandler from '../../../server/api/v1/reports/cost-centres/[ccId].get'
import exportHandler from '../../../server/api/v1/reports/export.get'
import type { DriverRow } from '../../../shared/reports/types'

const FINOPS = '9a1e0000-0000-4000-8000-0000000000f9'

let t: TestDb
let regionA = ''
let regionB = ''
let unitA = ''
let unitB = ''
let alice = ''
let bob = ''
let instAlice = ''
let instBob = ''
let projBillable = ''
let projPursuit = ''
let projBillable2 = ''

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

const gfo = (): Session =>
  ({ teammateId: FINOPS, email: 'dsp-finops@x.test', displayName: 'F', role: 'platform-admin', regionId: regionA, orgPath: 'dspa', issuedAt: new Date().toISOString() } as unknown as Session)
const developerA = (): Session =>
  ({ teammateId: alice, email: 'dsp-alice@x.test', displayName: 'Alice', role: 'developer', regionId: regionA, orgPath: 'dspa.team', issuedAt: new Date().toISOString() } as unknown as Session)

const cents = (n: number) => Math.round(n * 100)
const isoDay = (d: Date) => d.toISOString().slice(0, 10)
const RANGE = `from=${isoDay(new Date(Date.now() - 300 * 86_400_000))}&to=${isoDay(new Date(Date.now() + 5 * 86_400_000))}`

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const c = t.client

  const mkRegion = async (code: string) => {
    await c`INSERT INTO region (code, display_name) VALUES (${code}, ${code})`
    const [r] = await c<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code=${code}`
    return r!.id
  }
  const mkUnit = async (region: string, code: string, path = code, parent: string | null = null) => {
    await c`INSERT INTO org_unit (region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${region}::uuid, ${parent}::uuid, ${path}::ltree, ${code}, ${code}, 'bu', true)`
    const [r] = await c<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code=${code}`
    return r!.id
  }
  const mkTeammate = async (email: string, region: string, unit: string) => {
    await c`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      VALUES ('oid-'||${email}, ${email}, ${email}, ${region}::uuid, ${unit}::uuid, true)`
    const [r] = await c<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${email}`
    return r!.id
  }
  const mkInstance = async (tm: string, region: string, unit: string) => {
    await c`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
      VALUES (gen_random_uuid(), 'p-'||${tm}, ${tm}::uuid, 'claude-code', ${region}::uuid, ${unit}::uuid, 'h', 'P')`
    const [r] = await c<{ id: string }[]>`SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${tm}::uuid LIMIT 1`
    return r!.id
  }
  const mkProject = async (code: string, type: string, wbs: string | null, region: string, unit: string) => {
    await c`INSERT INTO project (code, code_hash, display_name, type, wbs_code, region_id, cost_owning_unit_id)
      VALUES (${code}, ${'hash-' + code}, ${code}, ${type}, ${wbs}, ${region}::uuid, ${unit}::uuid)`
    const [r] = await c<{ id: string }[]>`SELECT id::text AS id FROM project WHERE code=${code}`
    return r!.id
  }

  regionA = await mkRegion('dspa')
  regionB = await mkRegion('dspb')
  // why(rbac): a developer's scope is their home unit's subtree, and a unit with no parent is not a placed home, so region A's unit sits under a root.
  const rootA = await mkUnit(regionA, 'dspa')
  unitA = await mkUnit(regionA, 'dspa-team', 'dspa.team', rootA)
  unitB = await mkUnit(regionB, 'dspb')
  alice = await mkTeammate('dsp-alice@x.test', regionA, unitA)
  bob = await mkTeammate('dsp-bob@x.test', regionB, unitB)
  await c`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, is_active)
    VALUES (${FINOPS}::uuid, 'oid-dsp-finops', 'dsp-finops@x.test', 'F', ${regionA}::uuid, ${unitA}::uuid, true)`
  await grantReportAccess(c, FINOPS)
  instAlice = await mkInstance(alice, regionA, unitA)
  instBob = await mkInstance(bob, regionB, unitB)
  projBillable = await mkProject('DSP-B1', 'billable', 'W-100', regionA, unitA)
  projBillable2 = await mkProject('DSP-B2', 'billable', null, regionA, unitA)
  projPursuit = await mkProject('DSP-P1', 'pursuit', null, regionA, unitA)

  const ar = async (inst: string, tm: string, region: string, unit: string, project: string | null, activity: string | null, usd: number, sid: string) => {
    await c`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, activity, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES (${inst}::uuid, ${tm}::uuid, ${region}::uuid, ${unit}::uuid, ${unit}::uuid, ${project}::uuid, ${activity},
              'claude-code', 'claude-sonnet-4-6', 'input', 1000, ${usd}, 'tier-1', 'estimated', now(), ${sid})`
  }
  await ar(instAlice, alice, regionA, unitA, projBillable, 'coding', 10, 'dsp-1')
  await ar(instAlice, alice, regionA, unitA, projBillable2, 'Coding', 5, 'dsp-2')
  await ar(instAlice, alice, regionA, unitA, projPursuit, 'research', 20, 'dsp-3')
  await ar(instAlice, alice, regionA, unitA, null, null, 7, 'dsp-4')
  await ar(instBob, bob, regionB, unitB, null, 'coding', 100, 'dsp-5')

  await buildUsageRollup(t.db)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

interface DriversResp {
  headlineUsd: number
  rows: DriverRow[]
  axisNote?: string
  chargebackCoverage?: { providers: unknown[]; gaps: { reason: string }[] }
  splits?: Record<string, { rows: DriverRow[]; headlineUsd: number }>
}

describe('project-type split', () => {
  it('splits by type, counts projects, and has an On no project row that sums to the headline', async () => {
    const r = (await regionDrivers(ev(gfo(), `${RANGE}&axis=project-type`))) as unknown as DriversResp
    const by = Object.fromEntries(r.rows.map((x) => [x.label, x]))
    expect(cents(by['Billable']!.usd)).toBe(cents(15))
    expect(by['Billable']!.dims?.project_count).toBe('2')
    expect(cents(by['Pursuit']!.usd)).toBe(cents(20))
    expect(by['Pursuit']!.dims?.project_count).toBe('1')
    expect(cents(by['On no project']!.usd)).toBe(cents(7))
    expect(by['On no project']!.dims?.project_count).toBeUndefined()
    expect(cents(r.rows.reduce((a, x) => a + x.usd, 0))).toBe(cents(r.headlineUsd))
    expect(cents(r.headlineUsd)).toBe(cents(42))
  })

  it('is region-clamped: another region never leaks into a developer view', async () => {
    const r = (await regionDrivers(ev(developerA(), `${RANGE}&axis=project-type`))) as unknown as DriversResp
    expect(cents(r.headlineUsd)).toBe(cents(42))
    expect(r.rows.map((x) => x.label)).not.toContain('Project type not known')
  })

  it('clamps a developer who asks for another region to their own: region B usage never appears', async () => {
    // why(rbac): without a cross-region grant the route ignores `region` and keeps the caller's own scope, so the answer is the same 42 and never includes region B's 100
    const own = (await regionDrivers(ev(developerA(), `${RANGE}&axis=project-type`))) as unknown as DriversResp
    const asked = (await regionDrivers(ev(developerA(), `${RANGE}&axis=project-type&region=${regionB}`))) as unknown as DriversResp
    expect(cents(asked.headlineUsd)).toBe(cents(42))
    expect(asked.rows.map((x) => [x.label, cents(x.usd)])).toEqual(own.rows.map((x) => [x.label, cents(x.usd)]))
  })

  it('carries the attributed-usage gap note on the chargeback lens', async () => {
    const r = (await regionDrivers(ev(gfo(), `${RANGE}&axis=project-type&lane=chargeback`))) as unknown as DriversResp
    expect(r.chargebackCoverage?.gaps[0]?.reason).toContain('attributed usage')
  })
})

describe('kind-of-work split', () => {
  it('folds case, keeps a Not set row, and sums to the headline', async () => {
    const r = (await regionDrivers(ev(gfo(), `${RANGE}&axis=activity`))) as unknown as DriversResp
    const by = Object.fromEntries(r.rows.map((x) => [x.key, x]))
    expect(cents(by['coding']!.usd)).toBe(cents(15))
    expect(cents(by['research']!.usd)).toBe(cents(20))
    expect(cents(by['__null_activity']!.usd)).toBe(cents(7))
    expect(by['__null_activity']!.label).toBe('Not set')
    expect(cents(r.rows.reduce((a, x) => a + x.usd, 0))).toBe(cents(r.headlineUsd))
    expect(r.axisNote).toBeUndefined()
  })

  it('across all regions includes the second region', async () => {
    const r = (await regionDrivers(ev(gfo(), `${RANGE}&axis=activity&region=all`))) as unknown as DriversResp
    expect(cents(r.headlineUsd)).toBe(cents(142))
    const coding = r.rows.find((x) => x.key === 'coding')!
    expect(cents(coding.usd)).toBe(cents(115))
  })
})

describe('project columns on the project axis', () => {
  it('carries wbs_code and project_type on each project row', async () => {
    const r = (await regionDrivers(ev(gfo(), `${RANGE}&axis=project`))) as unknown as DriversResp
    const b1 = r.rows.find((x) => x.label.includes('DSP-B1'))!
    expect(b1.dims?.wbs_code).toBe('W-100')
    expect(b1.dims?.project_type).toBe('billable')
  })
})

describe('Business Unit drill splits', () => {
  it('serves both splits with the burn headline and an On no project row', async () => {
    const r = (await ccDrillHandler(ev(gfo(), RANGE, { ccId: unitA }))) as unknown as DriversResp
    expect(Object.keys(r.splits ?? {}).sort()).toEqual(['activity', 'project-type'])
    for (const s of Object.values(r.splits!)) {
      expect(cents(s.rows.reduce((a, x) => a + x.usd, 0))).toBe(cents(s.headlineUsd))
    }
    expect(r.splits!['project-type']!.rows.some((x) => x.label === 'On no project')).toBe(true)
  })
})

describe('CSV export', () => {
  const HEADER_END = ',wbs_code,project_type'

  it('ends the driver CSV header with the two columns on a split axis, blank on non-project rows', async () => {
    const csv = (await exportHandler(
      ev(gfo(), `scope=region&report=drivers&axis=project-type&${RANGE}`),
    )) as unknown as string
    const lines = csv.trim().split('\n')
    const header = lines.find((l) => l.startsWith('driver,'))!
    expect(header.endsWith(HEADER_END)).toBe(true)
    const billable = lines.find((l) => l.startsWith('Billable,'))!
    expect(billable.split(',').length).toBe(header.split(',').length)
    expect(billable.endsWith(',,')).toBe(true)
  })

  it('fills the columns on the project axis', async () => {
    const csv = (await exportHandler(
      ev(gfo(), `scope=region&report=drivers&axis=project&${RANGE}`),
    )) as unknown as string
    const line = csv.trim().split('\n').find((l) => l.includes('DSP-B1'))!
    expect(line.endsWith(',W-100,billable')).toBe(true)
  })
})
