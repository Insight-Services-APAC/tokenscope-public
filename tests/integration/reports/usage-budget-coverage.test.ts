// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { injectTestSession } from '../../helpers/auth'
import { grantReportAccess } from '../helpers/report-access'
import type { Session } from '../../../server/utils/auth'
import type { UsageBudgetCoverage } from '#shared/reports/types'
import regionIndex from '../../../server/api/v1/reports/region/index.get'
import reportsExport from '../../../server/api/v1/reports/export.get'

let t: TestDb
let regionA = ''
let regionB = ''
let regionC = ''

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
  return e as unknown as Parameters<typeof regionIndex>[0]
}
const evAll = (session: Session, query = '') =>
  ev(session, query ? `${query}&region=all` : 'region=all')

const gfo = (): Session =>
  ({ teammateId: '00000000-0000-0000-0000-000000000009', email: 'x@x.test', displayName: 'X', role: 'platform-admin', regionId: regionA, orgPath: 'a', issuedAt: new Date().toISOString() } as unknown as Session)
const subtreeCaller = (role: 'manager' | 'developer', regionId: string, orgPath: string): Session =>
  ({ teammateId: '00000000-0000-0000-0000-00000000000a', email: 'm@x.test', displayName: 'M', role, regionId, orgPath, issuedAt: new Date().toISOString() } as unknown as Session)
const regionAdmin = (regionId: string): Session =>
  ({ teammateId: '00000000-0000-0000-0000-00000000000b', email: 'a@x.test', displayName: 'A', role: 'admin', regionId, orgPath: 'bcc', issuedAt: new Date().toISOString() } as unknown as Session)

const cents = (n: number) => Math.round(n * 100)

interface CoverageResp {
  kpis: { genuineUsd: number }
  budgetCoverage: UsageBudgetCoverage
}

const A = { totalUsd: 364, budgetedUsd: 207, taggedNoBudgetUsd: 131, untaggedUsd: 17, untaggableUsd: 9 }
const B = { totalUsd: 545, budgetedUsd: 500, taggedNoBudgetUsd: 40, untaggedUsd: 3, untaggableUsd: 2 }
const C = { totalUsd: 105, budgetedUsd: 70, taggedNoBudgetUsd: 30, untaggedUsd: 5, untaggableUsd: 0 }
const C_PLAT = { totalUsd: 75, budgetedUsd: 70, taggedNoBudgetUsd: 0, untaggedUsd: 5, untaggableUsd: 0 }
const C_SALES = { totalUsd: 30, budgetedUsd: 0, taggedNoBudgetUsd: 30, untaggedUsd: 0, untaggableUsd: 0 }
const NOTHING = { totalUsd: 0, budgetedUsd: 0, taggedNoBudgetUsd: 0, untaggedUsd: 0, untaggableUsd: 0 }
const COMPANY = {
  totalUsd: 1014,
  budgetedUsd: 777,
  taggedNoBudgetUsd: 201,
  untaggedUsd: 25,
  untaggableUsd: 11,
}

const asCents = (c: UsageBudgetCoverage) => ({
  totalUsd: cents(c.totalUsd),
  budgetedUsd: cents(c.budgetedUsd),
  taggedNoBudgetUsd: cents(c.taggedNoBudgetUsd),
  untaggedUsd: cents(c.untaggedUsd),
  untaggableUsd: cents(c.untaggableUsd),
})
const expected = (e: typeof A) => ({
  totalUsd: cents(e.totalUsd),
  budgetedUsd: cents(e.budgetedUsd),
  taggedNoBudgetUsd: cents(e.taggedNoBudgetUsd),
  untaggedUsd: cents(e.untaggedUsd),
  untaggableUsd: cents(e.untaggableUsd),
})

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url

  const mkRegion = async (code: string, name: string) => {
    await t.client`INSERT INTO region (code, display_name) VALUES (${code}, ${name})`
    const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code=${code}`
    return r!.id
  }
  regionA = await mkRegion('bca', 'Coverage Region A')
  regionB = await mkRegion('bcb', 'Coverage Region B')
  regionC = await mkRegion('bcc', 'Coverage Region C')

  const mkUnit = async (
    region: string, path: string, code: string,
    opts: { displayName?: string; parentId?: string } = {},
  ) => {
    const displayName = opts.displayName ?? code
    const parentId = opts.parentId ?? null
    await t.client`INSERT INTO org_unit (region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${region}::uuid, ${parentId}::uuid, ${path}::ltree, ${code}, ${displayName}, 'bu', true)`
    const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE region_id=${region}::uuid AND code=${code}`
    return r!.id
  }
  const unitA = await mkUnit(regionA, 'bca', 'bca')
  const unitB = await mkUnit(regionB, 'bcb', 'bcb')
  const unitCRoot = await mkUnit(regionC, 'bcc', 'default', { displayName: 'Coverage Region C' })
  const unitCPlat = await mkUnit(regionC, 'bcc.plat', 'plat', {
    displayName: 'Platform Engineering', parentId: unitCRoot,
  })
  const unitCSales = await mkUnit(regionC, 'bcc.sales', 'sales', {
    displayName: 'Sales Engineering', parentId: unitCRoot,
  })

  const mkTeammate = async (region: string, unit: string, email: string) => {
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      VALUES ('oid-'||${email}, ${email}, ${email}, ${region}::uuid, ${unit}::uuid, true)`
    const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${email}`
    return r!.id
  }
  const alice = await mkTeammate(regionA, unitA, 'alice@bc.test')
  const bob = await mkTeammate(regionB, unitB, 'bob@bc.test')
  const pat = await mkTeammate(regionC, unitCPlat, 'pat@bc.test')
  const sam = await mkTeammate(regionC, unitCSales, 'sam@bc.test')

  // why(rbac): grants are keyed on teammate id, not role; no other persona in this file uses this id, so the grant widens nothing else.
  await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, is_active)
    VALUES ('00000000-0000-0000-0000-000000000009'::uuid, 'oid-bc-finops', 'bc-finops@x.test', 'BC Finops', ${regionA}::uuid, ${unitA}::uuid, true)`
  await grantReportAccess(t.client, '00000000-0000-0000-0000-000000000009')

  const mkInstance = async (teammate: string, region: string, unit: string) => {
    await t.client`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
      VALUES (gen_random_uuid(), 'p-'||${teammate}, ${teammate}::uuid, 'claude-code', ${region}::uuid, ${unit}::uuid, 'h', 'P')`
    const [r] = await t.client<{ id: string }[]>`SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${teammate}::uuid LIMIT 1`
    return r!.id
  }
  const instAlice = await mkInstance(alice, regionA, unitA)
  const instBob = await mkInstance(bob, regionB, unitB)
  const instPat = await mkInstance(pat, regionC, unitCPlat)
  const instSam = await mkInstance(sam, regionC, unitCSales)

  const mkProject = async (code: string, region: string, cou: string) => {
    await t.client`INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
      VALUES (${code}, 'h-'||${code}, ${code}, 'billable', ${region}::uuid, ${cou}::uuid)`
    const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM project WHERE code=${code}`
    return r!.id
  }
  const aFunded = await mkProject('A-FUNDED', regionA, unitA)
  const aTopup = await mkProject('A-TOPUP', regionA, unitA)
  const aPerdev = await mkProject('A-PERDEV', regionA, unitA)
  const aBare = await mkProject('A-BARE', regionA, unitA)
  const aLapsed = await mkProject('A-LAPSED', regionA, unitA)
  const aZero = await mkProject('A-ZERO', regionA, unitA)
  const bFunded = await mkProject('B-FUNDED', regionB, unitB)
  const bBare = await mkProject('B-BARE', regionB, unitB)
  const cFunded = await mkProject('C-FUNDED', regionC, unitCPlat)
  const cBare = await mkProject('C-BARE', regionC, unitCSales)

  await t.client`INSERT INTO audit_event (event_type, actor_system, payload) VALUES ('seed', 'test', '{}'::jsonb)`
  const [{ id: auditId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM audit_event ORDER BY ts_recorded DESC LIMIT 1`
  const alloc = async (
    project: string, usd: number, kind: string, lo: string, hi: string | null,
    scopeType = 'project',
  ) => {
    await t.client`INSERT INTO allocation (scope_type, scope_id, budget_usd, effective, allocation_kind, audit_event_id)
      VALUES (${scopeType}, ${project}::uuid, ${usd}, tstzrange(${lo}::timestamptz, ${hi}::timestamptz, '[)'), ${kind}, ${auditId}::uuid)`
  }
  await alloc(aFunded, 400, 'baseline', '2026-03-01', '2026-04-01')
  await alloc(aFunded, 90, 'top-up', '2026-03-10', '2026-04-01')
  await alloc(aTopup, 60, 'top-up', '2026-03-05', '2026-04-01')
  await alloc(aLapsed, 500, 'baseline', '2025-01-01', '2026-02-01')
  await alloc(bFunded, 900, 'baseline', '2026-01-01', null)
  await alloc(cFunded, 900, 'baseline', '2026-03-01', '2026-04-01')
  await alloc(aZero, 0, 'baseline', '2026-03-01', '2026-04-01')
  await alloc(aBare, 750, 'baseline', '2026-03-01', '2026-04-01', 'region')

  const capPerDev = async (project: string, teammate: string, usd: number, lo: string, hi: string) => {
    await t.client`INSERT INTO allocation (scope_type, scope_id, teammate_id, budget_usd, effective, allocation_kind, audit_event_id)
      VALUES ('project', ${project}::uuid, ${teammate}::uuid, ${usd},
              tstzrange(${lo}::timestamptz, ${hi}::timestamptz, '[)'), 'baseline', ${auditId}::uuid)`
  }
  await capPerDev(aPerdev, alice, 300, '2026-03-01', '2026-04-01')
  await capPerDev(aFunded, alice, 100, '2026-03-01', '2026-04-01')

  const ar = async (
    inst: string, tm: string, region: string, unit: string,
    day: string, cost: number, projectId: string | null, tool = 'claude-code',
  ) => {
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model,
         token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES (${inst}::uuid, ${tm}::uuid, ${region}::uuid, ${unit}::uuid, ${unit}::uuid, ${projectId}::uuid,
              ${tool}, 'claude-sonnet-4-6', 'input', 1000, ${cost}, 'tier-1', 'estimated',
              (${day}::date)::timestamp, 'conv-'||${tm}||'-'||${day}||'-'||${cost}::text)`
  }
  await ar(instAlice, alice, regionA, unitA, '2026-03-02', 120, aFunded)
  await ar(instAlice, alice, regionA, unitA, '2026-03-06', 50, aTopup)
  await ar(instAlice, alice, regionA, unitA, '2026-03-03', 64, aBare)
  await ar(instAlice, alice, regionA, unitA, '2026-03-04', 23, aLapsed)
  await ar(instAlice, alice, regionA, unitA, '2026-03-07', 13, aZero)
  await ar(instAlice, alice, regionA, unitA, '2026-03-12', 31, aPerdev)
  await ar(instAlice, alice, regionA, unitA, '2026-03-05', 11, null)
  await ar(instBob, bob, regionB, unitB, '2026-03-02', 500, bFunded)
  await ar(instBob, bob, regionB, unitB, '2026-03-03', 40, bBare)
  await ar(instBob, bob, regionB, unitB, '2026-03-04', 3, null)
  await ar(instPat, pat, regionC, unitCPlat, '2026-03-02', 70, cFunded)
  await ar(instPat, pat, regionC, unitCPlat, '2026-03-03', 5, null)
  await ar(instSam, sam, regionC, unitCSales, '2026-03-02', 30, cBare)
  await ar(instAlice, alice, regionA, unitA, '2026-02-28', 999, aFunded)
  await ar(instAlice, alice, regionA, unitA, '2026-04-01', 777, null)

  const uu = async (tm: string, region: string, unit: string, day: string, cost: number, projectId: string | null) => {
    await t.client`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, project_id, day, tool, cost_usd, tokens, source)
      VALUES (${tm}::uuid, ${region}::uuid, ${unit}::uuid, ${projectId}::uuid, ${day}::date, 'claude-code', ${cost}, 0, 'api-reconciled')`
  }
  await uu(alice, regionA, unitA, '2026-03-08', 37, aFunded)
  await uu(alice, regionA, unitA, '2026-03-09', 6, null)

  const ingest = async (tm: string, region: string, unit: string, day: string, cost: number, tool: string) => {
    await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source,
        region_id, org_unit_id, cost_owning_unit_id, dimension_source)
      VALUES (${tm}::uuid, ${day}::date, ${tool}, 100, 100, ${cost}, 'anthropic-analytics-api',
        ${region}::uuid, ${unit}::uuid, ${unit}::uuid, 'ingest-snapshot')`
  }
  await ingest(alice, regionA, unitA, '2026-03-11', 9, 'claude-ai')
  await ingest(bob, regionB, unitB, '2026-03-11', 2, 'claude-cowork')

  await buildUsageRollup(t.db)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('GET /reports/across-regions — budgetCoverage (whole company)', () => {
  it('decomposes the company total into the four coverage buckets, by amount', async () => {
    const r = (await regionIndex(evAll(gfo(), 'month=2026-03'))) as unknown as CoverageResp
    expect(asCents(r.budgetCoverage)).toEqual(expected(COMPANY))
  })

  it('THE IDENTITY: the four parts partition the headline they are rendered beside', async () => {
    const r = (await regionIndex(evAll(gfo(), 'month=2026-03'))) as unknown as CoverageResp
    const c = r.budgetCoverage
    expect(cents(c.totalUsd)).toBe(cents(r.kpis.genuineUsd))
    expect(cents(c.budgetedUsd + c.taggedNoBudgetUsd + c.untaggedUsd + c.untaggableUsd)).toBe(
      cents(c.totalUsd),
    )
  })

  it('a window with no usage reports zeros, not a fabricated share', async () => {
    const r = (await regionIndex(evAll(gfo(), 'month=2026-05'))) as unknown as CoverageResp
    expect(asCents(r.budgetCoverage)).toEqual(expected(NOTHING))
  })
})

describe('GET /reports/regional — budgetCoverage (region-clamped)', () => {
  it('reports region A alone — never the company, in ANY bucket', async () => {
    const r = (await regionIndex(ev(gfo(), `month=2026-03&region=${regionA}`))) as unknown as CoverageResp
    expect(asCents(r.budgetCoverage)).toEqual(expected(A))
    expect(asCents(r.budgetCoverage)).not.toEqual(expected(COMPANY))
  })

  it('reports region B alone — so the clamp is threaded, not merely present', async () => {
    const r = (await regionIndex(ev(gfo(), `month=2026-03&region=${regionB}`))) as unknown as CoverageResp
    expect(asCents(r.budgetCoverage)).toEqual(expected(B))
  })

  it('THE IDENTITY holds under a clamp too', async () => {
    for (const region of [regionA, regionB]) {
      const r = (await regionIndex(ev(gfo(), `month=2026-03&region=${region}`))) as unknown as CoverageResp
      const c = r.budgetCoverage
      expect(cents(c.totalUsd)).toBe(cents(r.kpis.genuineUsd))
      expect(cents(c.budgetedUsd + c.taggedNoBudgetUsd + c.untaggedUsd + c.untaggableUsd)).toBe(
        cents(c.totalUsd),
      )
    }
  })
})

describe('what counts as inside the budget lens', () => {
  const coverageA = async () => {
    const r = (await regionIndex(ev(gfo(), `month=2026-03&region=${regionA}`))) as unknown as CoverageResp
    return r.budgetCoverage
  }

  it('RECONCILED spend on a budgeted project is inside it (arm 2, $37)', async () => {
    const c = await coverageA()
    expect(cents(c.budgetedUsd)).toBe(cents(A.budgetedUsd))
    expect(cents(c.budgetedUsd)).not.toBe(cents(A.budgetedUsd - 37))
    expect(cents(c.untaggedUsd)).not.toBe(cents(A.untaggedUsd + 37))
  })

  it('a TOP-UP is budget: a top-up-only project is inside it ($50)', async () => {
    const c = await coverageA()
    expect(cents(c.budgetedUsd)).not.toBe(cents(A.budgetedUsd - 50))
    expect(cents(c.taggedNoBudgetUsd)).not.toBe(cents(A.taggedNoBudgetUsd + 50))
  })

  it('an allocation on ANOTHER scope axis is not this project\'s budget ($64)', async () => {
    const c = await coverageA()
    expect(cents(c.budgetedUsd)).not.toBe(cents(A.budgetedUsd + 64))
    expect(cents(c.budgetedUsd)).toBe(cents(A.budgetedUsd))
    expect(cents(c.taggedNoBudgetUsd)).toBe(cents(A.taggedNoBudgetUsd))
  })

  it('a $0 allocation is NOT a budget — its spend is tagged-but-unbudgeted ($13)', async () => {
    const c = await coverageA()
    expect(cents(c.budgetedUsd)).not.toBe(cents(A.budgetedUsd + 13))
    expect(cents(c.budgetedUsd)).toBe(cents(A.budgetedUsd))
    expect(cents(c.taggedNoBudgetUsd)).toBe(cents(A.taggedNoBudgetUsd))
  })

  it('a budget that ENDED before the window is outside it ($23)', async () => {
    const c = await coverageA()
    expect(cents(c.taggedNoBudgetUsd)).toBe(cents(A.taggedNoBudgetUsd))
    expect(cents(c.budgetedUsd)).not.toBe(cents(A.budgetedUsd + 23))
  })

  it('a PER-DEVELOPER cap is not budget on its own: a cap with no pool is outside it ($31)', async () => {
    const c = await coverageA()
    expect(cents(c.budgetedUsd)).toBe(cents(A.budgetedUsd))
    expect(cents(c.budgetedUsd)).not.toBe(cents(A.budgetedUsd + 31))
    expect(cents(c.taggedNoBudgetUsd)).not.toBe(cents(A.taggedNoBudgetUsd - 31))
  })

  it('a project with a baseline AND a top-up AND a per-dev cap is counted ONCE', async () => {
    const c = await coverageA()
    expect(cents(c.totalUsd)).toBe(cents(A.totalUsd))
    expect(cents(c.budgetedUsd)).not.toBe(cents(A.budgetedUsd + 157))
    expect(cents(c.budgetedUsd)).not.toBe(cents(A.budgetedUsd + 314))
  })

  it('spend either side of the window is outside the denominator', async () => {
    const c = await coverageA()
    expect(cents(c.totalUsd)).toBe(cents(A.totalUsd))
    expect(cents(c.totalUsd)).not.toBe(cents(A.totalUsd + 999))
    expect(cents(c.totalUsd)).not.toBe(cents(A.totalUsd + 777))
  })

  it('region C sums its two subtrees — the region node still answers for the region', async () => {
    const r = (await regionIndex(ev(gfo(), `month=2026-03&region=${regionC}`))) as unknown as CoverageResp
    expect(asCents(r.budgetCoverage)).toEqual(expected(C))
  })

  it('arm 3 is UNTAGGABLE, never untagged ($9)', async () => {
    const c = await coverageA()
    expect(cents(c.untaggableUsd)).toBe(cents(A.untaggableUsd))
    expect(cents(c.untaggedUsd)).toBe(cents(A.untaggedUsd))
    expect(cents(c.untaggedUsd)).not.toBe(cents(A.untaggedUsd + 9))
  })
})

describe('budgetCoverage.scopeLabel — the scope the figures were actually computed for', () => {
  const coverageFor = async (session: Session, query: string) =>
    ((await regionIndex(ev(session, query))) as unknown as CoverageResp).budgetCoverage

  it.each(['manager', 'developer'] as const)(
    'a %s reads their OWN org unit, by name and by amount — never the region',
    async (role) => {
      const c = await coverageFor(subtreeCaller(role, regionC, 'bcc.plat'), 'month=2026-03')
      expect(c.scopeLabel).toBe('Platform Engineering')
      expect(c.scopeLabel).not.toBe('Coverage Region C')
      expect(asCents(c)).toEqual(expected(C_PLAT))
      expect(asCents(c)).not.toEqual(expected(C))
    },
  )

  it('the sibling subtree gets its OWN name and figures — the label is threaded, not fixed', async () => {
    const c = await coverageFor(subtreeCaller('manager', regionC, 'bcc.sales'), 'month=2026-03')
    expect(c.scopeLabel).toBe('Sales Engineering')
    expect(asCents(c)).toEqual(expected(C_SALES))
  })

  it('a region ADMIN reads the region — the region name is right when the clamp IS the region', async () => {
    const c = await coverageFor(regionAdmin(regionC), 'month=2026-03')
    expect(c.scopeLabel).toBe('Coverage Region C')
    expect(asCents(c)).toEqual(expected(C))
  })

  it('an `ou` drill names the DRILLED unit, not the caller home it was reached from', async () => {
    const [ouSales] = [...(await t.client<{ id: string }[]>`
      SELECT id::text AS id FROM org_unit WHERE region_id=${regionC}::uuid AND code='sales'`)]
    const c = await coverageFor(gfo(), `month=2026-03&region=${regionC}&ou=${ouSales!.id}`)
    expect(c.scopeLabel).toBe('Sales Engineering')
    expect(asCents(c)).toEqual(expected(C_SALES))
  })

  it('the whole-company report names the whole company', async () => {
    const r = (await regionIndex(evAll(gfo(), 'month=2026-03'))) as unknown as CoverageResp
    expect(r.budgetCoverage.scopeLabel).toBe('the whole company')
  })

  it('a caller placed AT the region root gets NO scope name — not the region', async () => {
    const c = await coverageFor(subtreeCaller('manager', regionC, 'bcc'), 'month=2026-03')
    expect(c.scopeLabel).toBeNull()
    expect(asCents(c)).toEqual(expected(NOTHING))
    const regionView = await coverageFor(regionAdmin(regionC), 'month=2026-03')
    expect(regionView.scopeLabel).toBe('Coverage Region C')
    expect(regionView.totalUsd).toBeGreaterThan(0)
  })

  it('an empty WINDOW still names the scope — only an unresolved scope is nameless', async () => {
    const c = await coverageFor(subtreeCaller('manager', regionC, 'bcc.plat'), 'month=2026-05')
    expect(c.scopeLabel).toBe('Platform Engineering')
    expect(asCents(c)).toEqual(expected(NOTHING))
  })
})

describe('the Regional CSV export stamps the scope its rows were clamped to', () => {
  const exportCsv = async (session: Session, query: string): Promise<string> =>
    (await reportsExport(ev(session, query))) as unknown as string

  const scopeStamp = (csv: string): string => csv.split('\n')[0]!.split('scope=')[1]!
  const rowTotalUsd = (csv: string): number =>
    csv
      .split('\n')
      .slice(2)
      .filter((l) => l.trim() !== '')
      .reduce((a, l) => a + Number(l.split(',')[1]), 0)

  const driversFor = (session: Session, month = 'month=2026-03') =>
    exportCsv(session, `scope=region&report=drivers&${month}`)

  it.each(['drivers', 'trend', 'practices'] as const)(
    'a subtree manager exporting %s is stamped with their unit, never the region',
    async (report) => {
      const csv = await exportCsv(
        subtreeCaller('manager', regionC, 'bcc.plat'),
        `scope=region&report=${report}&month=2026-03`,
      )
      expect(scopeStamp(csv)).toBe('Platform Engineering')
      expect(scopeStamp(csv)).not.toBe('Coverage Region C')
    },
  )

  it('the rows under that stamp are the subtree’s money, not the region’s', async () => {
    const subtree = await driversFor(subtreeCaller('manager', regionC, 'bcc.plat'))
    const region = await driversFor(regionAdmin(regionC))

    expect(scopeStamp(subtree)).toBe('Platform Engineering')
    expect(rowTotalUsd(subtree)).toBeCloseTo(C_PLAT.totalUsd, 2)

    expect(scopeStamp(region)).toBe('Coverage Region C')
    expect(rowTotalUsd(region)).toBeCloseTo(C.totalUsd, 2)

    expect(scopeStamp(subtree)).not.toBe(scopeStamp(region))
    expect(rowTotalUsd(subtree)).toBeLessThan(rowTotalUsd(region))
  })

  it('the sibling subtree is stamped with ITS own name — the label is threaded, not fixed', async () => {
    const csv = await driversFor(subtreeCaller('manager', regionC, 'bcc.sales'))
    expect(scopeStamp(csv)).toBe('Sales Engineering')
    expect(rowTotalUsd(csv)).toBeCloseTo(C_SALES.totalUsd, 2)
  })

  it('an `ou` drill is stamped with the drilled unit', async () => {
    const [ouSales] = [
      ...(await t.client<{ id: string }[]>`
      SELECT id::text AS id FROM org_unit WHERE region_id=${regionC}::uuid AND code='sales'`),
    ]
    const csv = await driversFor(gfo(), `month=2026-03&region=${regionC}&ou=${ouSales!.id}`)
    expect(scopeStamp(csv)).toBe('Sales Engineering')
    expect(rowTotalUsd(csv)).toBeCloseTo(C_SALES.totalUsd, 2)
  })

  it('a caller whose clamp resolves to NO org unit is stamped as having none', async () => {
    const csv = await driversFor(subtreeCaller('manager', regionC, 'bcc'))
    expect(scopeStamp(csv)).toBe('no resolved scope')
    expect(scopeStamp(csv)).not.toBe('Coverage Region C')
    expect(rowTotalUsd(csv)).toBeCloseTo(0, 2)

    expect(rowTotalUsd(await driversFor(regionAdmin(regionC)))).toBeGreaterThan(0)
  })
})
