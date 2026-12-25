// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import handler from '../../../server/api/v1/auth/me.get'
import { resolveReportingNav } from '../../../server/auth/nav-visibility'
import metaHandler from '../../../server/api/v1/reports/meta.get'
import { UNASSIGNED_REGION_CODE } from '../../../shared/placement/holding-nodes'

let t: TestDb
let regionId = ''
let couId = ''
let plainCouId = ''
let ownerId = ''
let strangerId = ''
let grantedId = ''
let holdingRegionId = ''
let holdingDevId = ''

const ev = (session: Session) => {
  const headers: Record<string, string> = { host: 'localhost:3450' }
  const e = {
    method: 'GET',
    path: '/x',
    context: { params: {} },
    node: {
      req: {
        method: 'GET',
        url: '/x',
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { ...headers }
        },
      },
      res: {
        _headers: {} as Record<string, unknown>,
        statusCode: 200,
        getHeader() {},
        setHeader() {},
        removeHeader() {},
        appendHeader() {},
        get headersSent() {
          return false
        },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as unknown as Parameters<typeof handler>[0]
}

const sessionFor = (teammateId: string, role: string, email: string, inRegion?: string): Session =>
  ({
    teammateId,
    email,
    displayName: email,
    role,
    regionId: inRegion ?? regionId,
    orgPath: 'n',
    issuedAt: new Date().toISOString(),
  }) as unknown as Session

interface MeResp {
  authenticated: boolean
  reporting?: { visible: boolean; scope: 'cost-centre' | null }
  finops?: boolean
}
const call = async (s: Session) => (await handler(ev(s))) as unknown as MeResp

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url

  await t.client`INSERT INTO region (code, display_name) VALUES ('rn', 'Region N')`
  ;[{ id: regionId }] = await t.client<
    { id: string }[]
  >`SELECT id::text AS id FROM region WHERE code='rn'`

  const mkUnit = async (path: string, code: string, owning: boolean) => {
    await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${regionId}::uuid, ${path}::ltree, ${code}, ${code}, 'bu', ${owning})`
    const [r] = await t.client<
      { id: string }[]
    >`SELECT id::text AS id FROM org_unit WHERE code=${code}`
    return r!.id
  }
  couId = await mkUnit('n', 'n', true)
  plainCouId = await mkUnit('n.sub', 'nsub', false)

  const mkTeammate = async (email: string) => {
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      VALUES ('oid-'||${email}, ${email}, ${email}, ${regionId}::uuid, ${plainCouId}::uuid, true)`
    const [r] = await t.client<
      { id: string }[]
    >`SELECT id::text AS id FROM teammate WHERE email=${email}`
    return r!.id
  }
  ownerId = await mkTeammate('owner@n.test')
  strangerId = await mkTeammate('stranger@n.test')
  grantedId = await mkTeammate('granted@n.test')

  await t.client`INSERT INTO region (code, display_name) VALUES (${UNASSIGNED_REGION_CODE}, 'Unassigned')
    ON CONFLICT (code) DO NOTHING`
  ;[{ id: holdingRegionId }] = await t.client<
    { id: string }[]
  >`SELECT id::text AS id FROM region WHERE code=${UNASSIGNED_REGION_CODE}`
  await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${holdingRegionId}::uuid, 'holdn'::ltree, 'holdn', 'holdn', 'holding', false)
    ON CONFLICT DO NOTHING`
  const [holdUnit] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='holdn'`
  await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
    VALUES ('oid-hold', 'hold@n.test', 'hold', ${holdingRegionId}::uuid, ${holdUnit!.id}::uuid, true)`
  ;[{ id: holdingDevId }] = await t.client<
    { id: string }[]
  >`SELECT id::text AS id FROM teammate WHERE email='hold@n.test'`

  await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${couId}::uuid, ${ownerId}::uuid)`

  const [{ present }] = await t.client<{ present: boolean }[]>`
    SELECT to_regclass('report_access_grant') IS NOT NULL AS present`
  if (!present) throw new Error('report_access_grant is missing — the grant arm cannot be tested')
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('GET /auth/me — reporting nav verdict', () => {
  it('a plain developer in a real region gets the entry, undeep-linked (the server serves their own region)', async () => {
    const r = await call(sessionFor(strangerId, 'developer', 'stranger@n.test'))
    expect(r.authenticated).toBe(true)
    expect(r.reporting).toEqual({ visible: true, scope: null })
  })

  it('a developer with no region (the holding region) does NOT get an entry that leads to an empty report', async () => {
    const r = await call(sessionFor(holdingDevId, 'developer', 'hold@n.test', holdingRegionId))
    expect(r.reporting).toEqual({ visible: false, scope: null })
  })

  it('the menu verdict and reports/meta agree: visible exactly when meta lists at least one tab', async () => {
    const cases: [string, string, string, string?][] = [
      [strangerId, 'developer', 'stranger@n.test'],
      [ownerId, 'developer', 'owner@n.test'],
      [holdingDevId, 'developer', 'hold@n.test', holdingRegionId],
    ]
    for (const [id, role, email, inRegion] of cases) {
      const s = sessionFor(id, role, email, inRegion)
      const nav = await call(s)
      const meta = (await metaHandler(ev(s) as never)) as unknown as { scopes: string[] }
      expect(nav.reporting?.visible, email).toBe(meta.scopes.length > 0)
    }
  })

  it('a developer reads their own region report over the route, and only that region', async () => {
    const s = sessionFor(strangerId, 'developer', 'stranger@n.test')
    const meta = (await metaHandler(ev(s) as never)) as unknown as {
      scopes: string[]
      region: { landing: string | null; allRegions: boolean }
      drill: { teammate: unknown }
    }
    expect(meta.scopes).toEqual(['region'])
    expect(meta.region).toEqual({ landing: 'own-region', allRegions: false })
    expect(meta.drill.teammate).toBe(false)
  })

  it('a Business-Unit OWNER gets the entry, deep-linked to their P&L', async () => {
    const r = await call(sessionFor(ownerId, 'developer', 'owner@n.test'))
    expect(r.reporting).toEqual({ visible: true, scope: 'cost-centre' })
  })

  it('a reporting ROLE gets the entry with NO deep-link', async () => {
    const ghost = '9a1e0000-0000-4000-8000-00000000beef'
    for (const role of ['manager', 'admin', 'platform-admin']) {
      const r = await call(sessionFor(ghost, role, `${role}@n.test`))
      expect(r.reporting, role).toEqual({ visible: true, scope: null })
    }
  })

  it('a reporting role touches the database ZERO times — proven, not assumed', async () => {
    const poisoned = {
      execute: () => {
        throw new Error('resolveReportingNav queried the database on the role fast path')
      },
    } as unknown as Parameters<typeof resolveReportingNav>[1]

    for (const role of ['manager', 'admin', 'platform-admin']) {
      const verdict = await resolveReportingNav(
        ev(sessionFor(ownerId, role, 'x@n.test')) as never,
        poisoned,
        ownerId,
        role,
      )
      expect(verdict, role).toEqual({ visible: true, scope: null })
    }
    await expect(
      resolveReportingNav(
        ev(sessionFor(ownerId, 'developer', 'x@n.test')) as never,
        poisoned,
        ownerId,
        'developer',
      ),
    ).rejects.toThrow(/queried the database/)
  })

  it('a developer holding only a report-access GRANT gets the entry, undeep-linked', async () => {
    await t.client`INSERT INTO report_access_grant (teammate_id, permission)
      VALUES (${grantedId}::uuid, 'operational')`
    const r = await call(sessionFor(grantedId, 'developer', 'granted@n.test'))
    expect(r.reporting).toEqual({ visible: true, scope: null })
  })

  it('the FinOps entry: an Admin by role, a finops grant holder of any role, and nobody else', async () => {
    const finopsOf = async (id: string, role: string) => (await call(sessionFor(id, role, `${role}@n.test`))).finops
    const ghost = '9a1e0000-0000-4000-8000-00000000beef'
    expect(await finopsOf(ghost, 'platform-admin')).toBe(true)
    for (const role of ['developer', 'manager', 'admin']) expect(await finopsOf(strangerId, role), role).toBe(false)
    const [grant] = await t.client<{ id: string }[]>`
      INSERT INTO report_access_grant (teammate_id, permission) VALUES (${strangerId}::uuid, 'finance') RETURNING id::text AS id`
    expect(await finopsOf(strangerId, 'developer')).toBe(false)
    await t.client`UPDATE report_access_grant SET permission = 'finops' WHERE id = ${grant!.id}::uuid`
    for (const role of ['developer', 'manager', 'admin']) expect(await finopsOf(strangerId, role), role).toBe(true)
    await t.client`UPDATE report_access_grant SET revoked_at = now(), revoked_by = ${ownerId}::uuid WHERE id = ${grant!.id}::uuid`
    expect(await finopsOf(strangerId, 'developer')).toBe(false)
  })

  it('a developer with people under them and no report tab still gets the entry, for "My team"', async () => {
    const s = sessionFor(holdingDevId, 'developer', 'holding@n.test', holdingRegionId)
    expect((await call(s)).reporting).toEqual({ visible: false, scope: null })
    const [me] = await t.client<{ oid: string }[]>`SELECT entra_oid AS oid FROM teammate WHERE id = ${holdingDevId}::uuid`
    await t.client`INSERT INTO reporting_line (oid, parent_oid, display_name) VALUES ('oid-report-of-holding', ${me!.oid}, 'A Report')`
    try {
      expect((await call(s)).reporting).toEqual({ visible: true, scope: null })
    } finally {
      await t.client`DELETE FROM reporting_line WHERE oid = 'oid-report-of-holding'`
    }
  })

  it('ownership of a RETIRED unit is not ownership', async () => {
    await t.client`UPDATE org_unit SET retired_at = now() WHERE id = ${couId}::uuid`
    try {
      const r = await call(sessionFor(ownerId, 'developer', 'owner@n.test'))
      expect(r.reporting).toEqual({ visible: true, scope: null })
    } finally {
      await t.client`UPDATE org_unit SET retired_at = NULL WHERE id = ${couId}::uuid`
    }
  })
})
