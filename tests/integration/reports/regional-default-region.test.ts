// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup, rebuildUsageRollup } from '../helpers/usage-rollup'
import { injectTestSession } from '../../helpers/auth'
import { grantReportAccess } from '../helpers/report-access'
import type { Session } from '../../../server/utils/auth'
import regionalIndex from '../../../server/api/v1/reports/region/index.get'
import regionalDrivers from '../../../server/api/v1/reports/region/drivers.get'
import regionalTrend from '../../../server/api/v1/reports/region/trend.get'
import regionalActiveTrend from '../../../server/api/v1/reports/region/active-trend.get'
import regionalSeasonality from '../../../server/api/v1/reports/region/seasonality.get'
import reportsExport from '../../../server/api/v1/reports/export.get'

let t: TestDb
let aardvarkId = ''
let zebraId = ''
let aardvarkUnit = ''
let zebraUnit = ''

const MONTH = 'month=2026-07'
const AARDVARK_USD = 11
const ZEBRA_USD = 23
const AARDVARK_USERS = 1
const ZEBRA_USERS = 2

const ev = (session: Session, query = '') => {
  const url = '/x' + (query ? `?${query}` : '')
  const headers: Record<string, string> = { host: 'localhost:3450', origin: 'http://localhost:3450' }
  const e = {
    method: 'GET',
    path: url,
    context: {},
    node: {
      req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, get headers() { return { ...headers } } },
      res: { _headers: {} as Record<string, unknown>, statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, appendHeader() {}, get headersSent() { return false } },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as unknown as Parameters<typeof regionalIndex>[0]
}

const sess = (role: string, teammateId: string, orgPath = 'zz'): Session =>
  ({
    teammateId,
    email: `${role}@z.test`,
    displayName: role,
    role,
    regionId: zebraId,
    orgPath,
    issuedAt: new Date().toISOString(),
  }) as unknown as Session

let zebraAdminId = ''
let zebraFinopsId = ''
let zebraPlatformId = ''

async function clearGrants(): Promise<void> {
  await t.client`DELETE FROM report_access_grant`
}

interface RegionRefLike {
  id: string
  code: string
  displayName: string
}
interface IndexResp {
  region: RegionRefLike | null
  regionOptions: RegionRefLike[]
  kpis: { genuineUsd: number }
}
interface DriversResp {
  region: RegionRefLike | null
  headlineUsd: number
  rows: { label: string; usd: number }[]
}
interface TrendResp {
  region: RegionRefLike | null
  series: { value: number }[]
}

async function resolveEverywhere(session: Session, query = MONTH) {
  const index = (await regionalIndex(ev(session, query))) as unknown as IndexResp
  const drivers = (await regionalDrivers(ev(session, query))) as unknown as DriversResp
  const trend = (await regionalTrend(ev(session, query))) as unknown as TrendResp
  const activeTrend = (await regionalActiveTrend(ev(session, query))) as unknown as {
    series: { claudeCode: number }[]
  }
  const seasonality = (await regionalSeasonality(ev(session, query))) as unknown as {
    cells: { value: number }[]
  }
  const csv = (await reportsExport(
    ev(session, `scope=region&report=drivers&${query}`),
  )) as unknown as string

  const csvScope = csv.split('\n')[0]!.split('scope=')[1]!
  const csvTotal = csv
    .split('\n')
    .slice(2)
    .filter((l) => l.trim() !== '')
    .reduce((a, l) => a + Number(l.split(',')[1]), 0)

  return {
    names: [index.region?.displayName, drivers.region?.displayName, trend.region?.displayName, csvScope],
    codes: [index.region?.code, drivers.region?.code, trend.region?.code],
    totals: [
      index.kpis.genuineUsd,
      drivers.headlineUsd,
      trend.series.reduce((a, p) => a + p.value, 0),
      seasonality.cells.reduce((a, c) => a + c.value, 0),
      csvTotal,
    ],
    activeUsers: activeTrend.series.reduce((a, p) => a + p.claudeCode, 0),
    regionOptions: index.regionOptions.map((o) => o.displayName),
    driverLabels: drivers.rows.map((r) => r.label),
  }
}

const mkRegion = async (code: string, name: string) => {
  await t.client`INSERT INTO region (code, display_name) VALUES (${code}, ${name})`
  const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code=${code}`
  return r!.id
}

const mkUnit = async (regionId: string, path: string, code: string, name: string) => {
  await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, ${path}::ltree, ${code}, ${name}, 'bu', true)`
  const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code=${code}`
  return r!.id
}

const mkTeammate = async (oid: string, email: string, name: string, regionId: string, unitId: string) => {
  await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
    VALUES (${oid}, ${email}, ${name}, ${regionId}::uuid, ${unitId}::uuid, true)`
  const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${email}`
  return r!.id
}

const mkProject = async (code: string, name: string, regionId: string, unitId: string) => {
  await t.client`INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
    VALUES (${code}, ${'h-' + code}, ${name}, 'billable', ${regionId}::uuid, ${unitId}::uuid)`
  const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM project WHERE code=${code}`
  return r!.id
}

const spend = async (teammateId: string, regionId: string, unitId: string, projectId: string, usd: number) => {
  await t.client`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
    VALUES (gen_random_uuid(), 'p', ${teammateId}::uuid, 'claude-code', ${regionId}::uuid, ${unitId}::uuid, 'h', 'P')`
  const [inst] = await t.client<{ id: string }[]>`SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${teammateId}::uuid LIMIT 1`
  await t.client`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${inst!.id}::uuid, ${teammateId}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid, ${projectId}::uuid, 'claude-code', 'claude-sonnet-4-6', 'input', 100, ${usd}, 'tier-1', 'estimated', '2026-07-02T00:00:00Z'::timestamptz, ${'c-' + teammateId})`
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url

  zebraId = await mkRegion('drz', 'Zebra Region')
  aardvarkId = await mkRegion('dra', 'Aardvark Region')

  zebraUnit = await mkUnit(zebraId, 'zz', 'zz', 'Zebra BU')
  aardvarkUnit = await mkUnit(aardvarkId, 'aa', 'aa', 'Aardvark BU')

  const ann = await mkTeammate('oid-ann', 'ann@a.test', 'Ann', aardvarkId, aardvarkUnit)
  const zoe = await mkTeammate('oid-zoe', 'zoe@z.test', 'Zoe', zebraId, zebraUnit)
  const zack = await mkTeammate('oid-zack', 'zack@z.test', 'Zack', zebraId, zebraUnit)
  zebraAdminId = await mkTeammate('oid-adm', 'admin@z.test', 'Zed Admin', zebraId, zebraUnit)
  zebraFinopsId = await mkTeammate('oid-gfo', 'zoe.orgwide@z.test', 'Zoe Finops', zebraId, zebraUnit)
  zebraPlatformId = await mkTeammate('oid-pa', 'platform-admin@z.test', 'Pat Admin', zebraId, zebraUnit)

  const projA = await mkProject('PROJ-A', 'Project Aardvark', aardvarkId, aardvarkUnit)
  const projZ = await mkProject('PROJ-Z', 'Project Zebra', zebraId, zebraUnit)

  await spend(ann, aardvarkId, aardvarkUnit, projA, AARDVARK_USD)
  await spend(zoe, zebraId, zebraUnit, projZ, 13)
  await spend(zack, zebraId, zebraUnit, projZ, 10)
  await buildUsageRollup(t.db)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('a caller who names NO region: region admin → own region; org-wide → alphabetical by role', () => {
  it('a region admin gets their own region, with every region in the picker', async () => {
    await clearGrants()
    const r = await resolveEverywhere(sess('admin', zebraAdminId))
    expect(new Set(r.names)).toEqual(new Set(['Zebra Region']))
    expect(new Set(r.totals)).toEqual(new Set([ZEBRA_USD]))
    expect(r.regionOptions).toEqual(['Aardvark Region', 'Zebra Region'])
  })

  it('a region admin GRANTED operational still opens on their own region', async () => {
    await clearGrants()
    await grantReportAccess(t.client, zebraAdminId, 'operational')
    try {
      const r = await resolveEverywhere(sess('admin', zebraAdminId))
      expect(new Set(r.names)).toEqual(new Set(['Zebra Region']))
      expect(new Set(r.totals)).toEqual(new Set([ZEBRA_USD]))
      expect(r.regionOptions).toEqual(['Aardvark Region', 'Zebra Region'])
    } finally {
      await clearGrants()
    }
  })

  it('global finance, GRANTED operational, gets the first by display name', async () => {
    await clearGrants()
    await grantReportAccess(t.client, zebraFinopsId, 'operational')
    try {
      const r = await resolveEverywhere(sess('platform-admin', zebraFinopsId))
      expect(new Set(r.names)).toEqual(new Set(['Aardvark Region']))
      expect(new Set(r.totals)).toEqual(new Set([AARDVARK_USD]))
      expect(r.regionOptions).toEqual(['Aardvark Region', 'Zebra Region'])
    } finally {
      await clearGrants()
    }
  })

  it('a platform admin, GRANTED operational, gets the same first-by-display-name', async () => {
    await clearGrants()
    await grantReportAccess(t.client, zebraPlatformId, 'operational')
    try {
      const r = await resolveEverywhere(sess('platform-admin', zebraPlatformId))
      expect(new Set(r.names)).toEqual(new Set(['Aardvark Region']))
      expect(new Set(r.totals)).toEqual(new Set([AARDVARK_USD]))
      expect(r.regionOptions).toEqual(['Aardvark Region', 'Zebra Region'])
    } finally {
      await clearGrants()
    }
  })

  it('an org-wide role (platform-admin), NO grant, opens alphabetical-first by ROLE', async () => {
    await clearGrants()
    const gfo = await resolveEverywhere(sess('platform-admin', zebraFinopsId))
    expect(new Set(gfo.names)).toEqual(new Set(['Aardvark Region']))
    expect(new Set(gfo.totals)).toEqual(new Set([AARDVARK_USD]))
    expect(gfo.regionOptions).toEqual(['Aardvark Region', 'Zebra Region'])

    const pa = await resolveEverywhere(sess('platform-admin', zebraPlatformId))
    expect(new Set(pa.names)).toEqual(new Set(['Aardvark Region']))
    expect(new Set(pa.totals)).toEqual(new Set([AARDVARK_USD]))
    expect(pa.regionOptions).toEqual(['Aardvark Region', 'Zebra Region'])
  })
})

describe('a named ?region still wins — the default is a default, not a clamp', () => {
  it('a region admin with NO grant opens a region other than their own', async () => {
    await clearGrants()
    const r = await resolveEverywhere(sess('admin', zebraAdminId), `${MONTH}&region=${aardvarkId}`)
    expect(new Set(r.names)).toEqual(new Set(['Aardvark Region']))
    expect(new Set(r.totals)).toEqual(new Set([AARDVARK_USD]))
  })

  it('global finance, GRANTED operational, can open a region other than the default', async () => {
    await clearGrants()
    await grantReportAccess(t.client, zebraFinopsId, 'operational')
    try {
      const r = await resolveEverywhere(sess('platform-admin', zebraFinopsId), `${MONTH}&region=${zebraId}`)
      expect(new Set(r.names)).toEqual(new Set(['Zebra Region']))
      expect(new Set(r.totals)).toEqual(new Set([ZEBRA_USD]))
    } finally {
      await clearGrants()
    }
  })

  it('a platform admin, GRANTED operational, can open a region other than the alphabetically-first', async () => {
    await clearGrants()
    await grantReportAccess(t.client, zebraPlatformId, 'operational')
    try {
      const r = await resolveEverywhere(sess('platform-admin', zebraPlatformId), `${MONTH}&region=${zebraId}`)
      expect(new Set(r.names)).toEqual(new Set(['Zebra Region']))
      expect(new Set(r.totals)).toEqual(new Set([ZEBRA_USD]))
    } finally {
      await clearGrants()
    }
  })
})

describe('never a wrong region under a wrong name', () => {
  const CASES: {
    who: string
    role: string
    teammate: () => string
    grant: boolean
    region: string
    usd: number
    users: number
  }[] = [
    { who: 'global finance (operational-granted)', role: 'platform-admin', teammate: () => zebraFinopsId, grant: true, region: 'Aardvark Region', usd: AARDVARK_USD, users: AARDVARK_USERS },
    { who: 'a platform admin (operational-granted)', role: 'platform-admin', teammate: () => zebraPlatformId, grant: true, region: 'Aardvark Region', usd: AARDVARK_USD, users: AARDVARK_USERS },
    { who: 'an operational-granted region admin — their own', role: 'admin', teammate: () => zebraAdminId, grant: true, region: 'Zebra Region', usd: ZEBRA_USD, users: ZEBRA_USERS },
    { who: 'an UNGRANTED region admin — their own', role: 'admin', teammate: () => zebraAdminId, grant: false, region: 'Zebra Region', usd: ZEBRA_USD, users: ZEBRA_USERS },
    { who: 'an UNGRANTED global finance — alphabetical by role', role: 'platform-admin', teammate: () => zebraFinopsId, grant: false, region: 'Aardvark Region', usd: AARDVARK_USD, users: AARDVARK_USERS },
  ]

  it.each(CASES)(
    '$who: every Regional endpoint resolves the SAME default',
    async ({ role, teammate, grant, region, usd, users }) => {
      await clearGrants()
      if (grant) await grantReportAccess(t.client, teammate(), 'operational')
      try {
        const r = await resolveEverywhere(sess(role, teammate()))

        expect(r.names).toHaveLength(4)
        expect(new Set(r.names)).toEqual(new Set([region]))
        expect(r.totals).toHaveLength(5)
        expect(new Set(r.totals)).toEqual(new Set([usd]))
        expect(r.activeUsers).toBe(users)
        expect(r.driverLabels).toEqual([region === 'Zebra Region' ? 'Project Zebra' : 'Project Aardvark'])
      } finally {
        await clearGrants()
      }
    },
  )

  it('holds for a NAMED region too, not just the default', async () => {
    await clearGrants()
    await grantReportAccess(t.client, zebraPlatformId, 'operational')
    try {
      const r = await resolveEverywhere(
        sess('platform-admin', zebraPlatformId),
        `${MONTH}&region=${zebraId}`,
      )
      expect(new Set(r.names)).toEqual(new Set(['Zebra Region']))
      expect(new Set(r.totals)).toEqual(new Set([ZEBRA_USD]))
      expect(r.activeUsers).toBe(ZEBRA_USERS)
    } finally {
      await clearGrants()
    }
  })
})

describe('two regions sharing a display name still resolve to ONE region', () => {
  const TWIN_NAME = 'Aaa Twin Region'
  const TWIN_A_USD = 7
  const TWIN_B_USD = 5

  beforeAll(async () => {
    await grantReportAccess(t.client, zebraPlatformId, 'operational')
    const twinA = await mkRegion('dt-a', TWIN_NAME)
    const twinB = await mkRegion('dt-b', TWIN_NAME)
    const unitA = await mkUnit(twinA, 'ta', 'ta', 'Twin A BU')
    const unitB = await mkUnit(twinB, 'tb', 'tb', 'Twin B BU')
    const tomA = await mkTeammate('oid-ta', 'ta@t.test', 'Tam A', twinA, unitA)
    const tomB = await mkTeammate('oid-tb', 'tb@t.test', 'Tam B', twinB, unitB)
    const projTA = await mkProject('PROJ-TA', 'Project Twin A', twinA, unitA)
    const projTB = await mkProject('PROJ-TB', 'Project Twin B', twinB, unitB)
    await spend(tomA, twinA, unitA, projTA, TWIN_A_USD)
    await spend(tomB, twinB, unitB, projTB, TWIN_B_USD)
    await rebuildUsageRollup(t.db)
  })

  async function resolvedTwin(): Promise<string> {
    const r = await resolveEverywhere(sess('platform-admin', zebraPlatformId))
    expect(new Set(r.names)).toEqual(new Set([TWIN_NAME]))
    expect(r.codes).toHaveLength(3)
    expect(new Set(r.codes).size).toBe(1)
    expect(r.totals).toHaveLength(5)
    expect(new Set(r.totals).size).toBe(1)
    const code = r.codes[0]!
    expect(r.totals[0]).toBe(code === 'dt-a' ? TWIN_A_USD : TWIN_B_USD)
    expect(r.driverLabels).toEqual([code === 'dt-a' ? 'Project Twin A' : 'Project Twin B'])
    return code
  }

  it('resolves to the (display_name, code) first row however the heap is ordered', async () => {
    const answers: string[] = []
    for (const rewrite of ['dt-a', 'dt-b', 'dt-a', 'dt-b', 'dt-a']) {
      answers.push(await resolvedTwin())
      await t.client`UPDATE region SET display_name = ${TWIN_NAME} WHERE code = ${rewrite}`
    }
    answers.push(await resolvedTwin())

    expect(answers).toEqual(['dt-a', 'dt-a', 'dt-a', 'dt-a', 'dt-a', 'dt-a'])
  })

  it('offers the picker both twins — the tiebreaker orders them, it does not hide one', async () => {
    const index = (await regionalIndex(
      ev(sess('platform-admin', zebraPlatformId), MONTH),
    )) as unknown as IndexResp
    expect(index.regionOptions.map((o) => o.code)).toEqual(['dt-a', 'dt-b', 'dra', 'drz'])
  })
})
