// @vitest-environment node
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { routeEvent } from '../helpers/route-event'
import { grantReportAccess } from '../helpers/report-access'
import { REPO_ROOT } from '../../helpers/admin-write-routes'
import type { Session } from '../../../server/utils/auth'
import type { ReportAccessPermission } from '../../../shared/auth/report-visibility'
import me from '../../../server/api/v1/auth/me.get'
import meta from '../../../server/api/v1/reports/meta.get'
import regionReport from '../../../server/api/v1/reports/region/index.get'
import unitsReport from '../../../server/api/v1/reports/cost-centres/index.get'
import financeReport from '../../../server/api/v1/reports/finance/index.get'
import grantRoute from '../../../server/api/v1/admin/report-access/index.post'
import revokeRoute from '../../../server/api/v1/admin/report-access/[id].delete'
import addMember from '../../../server/api/v1/admin/projects/[id]/assignments.post'

type Handler = (event: unknown) => Promise<unknown>

const FINOPS_DIR = join(REPO_ROOT, 'server/api/v1/finops')
const FINOPS_ROUTES = readdirSync(FINOPS_DIR, { recursive: true, encoding: 'utf8' })
  .filter((f) => f.endsWith('.ts'))
  .sort()

const id = (n: number) => `9a1e0000-0000-4000-8000-0000000d${String(n).padStart(4, '0')}`
const REGION = id(1)
const OTHER_REGION = id(2)
const ROOT = id(3)
const UNIT = id(4)
const OTHER_UNIT = id(5)
const PERSON = id(10)
const MEMBER = id(11)
const ADMIN = id(12)
const PROJECT = id(20)
const OTHER_PROJECT = id(21)
const NOTHING = id(99)

let t: TestDb

const as = (role: string, teammateId = PERSON): Session =>
  ({ teammateId, email: `${role}@fa.test`, displayName: role, role, regionId: REGION, orgPath: 'fa.team', issuedAt: '2026-12-01T00:00:00.000Z' }) as unknown as Session

const run = (handler: unknown, session: Session, opts: Omit<Parameters<typeof routeEvent>[0], 'method' | 'session'> & { method?: string } = {}) =>
  (handler as Handler)(routeEvent({ method: 'GET', session, ...opts }))

async function status(call: Promise<unknown>): Promise<number> {
  try {
    await call
    return 200
  } catch (e) {
    const { statusCode } = e as { statusCode?: number }
    if (statusCode === undefined) throw e
    return statusCode
  }
}

async function finopsRoutesOpen(session: Session): Promise<string[]> {
  const open: string[] = []
  for (const route of FINOPS_ROUTES) {
    const { default: handler } = (await import(join(FINOPS_DIR, route))) as { default: unknown }
    const method = /\.(\w+)\.ts$/.exec(route)![1]!.toUpperCase()
    const s = await status(run(handler, session, { method, params: { id: NOTHING }, body: {} }))
    // why(invariant): the calls carry no real id or body, so 400 and 404 are answers from behind the guard; a 5xx is a broken route, not an open one.
    expect(s, route).toBeLessThan(500)
    if (s !== 403) open.push(route)
  }
  return open
}

interface Opens {
  tabs: string[]
  everyRegion: boolean
  everyUnit: boolean
  finance: boolean
  finops: boolean
}

async function whatOpens(session: Session): Promise<Opens> {
  const m = (await run(meta, session)) as { scopes: string[]; region: { allRegions: boolean } }
  const nav = (await run(me, session)) as { finops: boolean }
  const everyRegion = (await status(run(regionReport, session, { query: { month: '2026-11', region: 'all' } }))) === 200
  const units = (await run(unitsReport, session, { query: { month: '2026-11' } }).catch((e: { statusCode?: number }) => {
    if (e.statusCode === 403) return { costCentres: [] }
    throw e
  })) as unknown
  const finance = (await status(run(financeReport, session, { query: { month: '2026-11' } }))) === 200
  const finopsRoutes = await finopsRoutesOpen(session)
  // why(rbac): the FinOps tab and its routes open together or not at all; a route that differs from the tab fails here by name.
  expect(finopsRoutes).toEqual(nav.finops ? FINOPS_ROUTES : [])
  expect(everyRegion).toBe(m.region.allRegions)
  expect(finance).toBe(m.scopes.includes('finance'))
  return { tabs: m.scopes, everyRegion, everyUnit: JSON.stringify(units).includes(OTHER_UNIT), finance, finops: nav.finops }
}

const NOTHING_EXTRA: Opens = { tabs: ['region'], everyRegion: false, everyUnit: false, finance: false, finops: false }
const OPERATIONAL: Opens = { tabs: ['region', 'cost-centre'], everyRegion: true, everyUnit: true, finance: false, finops: false }
const EVERYTHING: Opens = { tabs: ['region', 'cost-centre', 'finance'], everyRegion: true, everyUnit: true, finance: true, finops: true }

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  await t.client`INSERT INTO region (id, code, display_name) VALUES (${REGION}::uuid, 'fa', 'FinOps Access'), (${OTHER_REGION}::uuid, 'fa2', 'Other')`
  await t.client`INSERT INTO org_unit (id, region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit) VALUES
    (${ROOT}::uuid, ${REGION}::uuid, NULL, 'fa', 'fa-root', 'Root', 'bu', false),
    (${UNIT}::uuid, ${REGION}::uuid, ${ROOT}::uuid, 'fa.team', 'fa-team', 'Team', 'bu', true),
    (${OTHER_UNIT}::uuid, ${OTHER_REGION}::uuid, NULL, 'fa2', 'fa2-unit', 'Other unit', 'bu', true)`
  await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, role, region_id, org_unit_id, is_active) VALUES
    (${PERSON}::uuid, 'fa-person', 'fa-person@x.test', 'Person', 'developer', ${REGION}::uuid, ${UNIT}::uuid, true),
    (${MEMBER}::uuid, 'fa-member', 'fa-member@x.test', 'Member', 'developer', ${REGION}::uuid, ${UNIT}::uuid, true),
    (${ADMIN}::uuid, 'fa-admin', 'fa-admin@x.test', 'Admin', 'platform-admin', ${REGION}::uuid, ${UNIT}::uuid, true)`
  await t.client`INSERT INTO project (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id) VALUES
    (${PROJECT}::uuid, 'FA-1', 'h-fa-1', 'Own project', 'internal', ${REGION}::uuid, ${UNIT}::uuid),
    (${OTHER_PROJECT}::uuid, 'FA-2', 'h-fa-2', 'Other project', 'internal', ${OTHER_REGION}::uuid, ${OTHER_UNIT}::uuid)`
  await buildUsageRollup(t.db)
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM report_access_grant`
})

describe('what each permission opens for a Developer', () => {
  it('reads the FinOps routes from disk', () => {
    expect(FINOPS_ROUTES).toContain('opportunities.get.ts')
    expect(FINOPS_ROUTES).toContain('campaigns/index.post.ts')
    expect(FINOPS_ROUTES.length).toBeGreaterThanOrEqual(13)
  })

  it.each<[string, ReportAccessPermission[], Opens]>([
    ['no grant', [], NOTHING_EXTRA],
    ['operational alone', ['operational'], OPERATIONAL],
    ['finance alone', ['finance'], { ...NOTHING_EXTRA, tabs: ['region', 'finance'], finance: true }],
    ['operational and finance', ['operational', 'finance'], { ...EVERYTHING, finops: false }],
    ['finops alone', ['finops'], EVERYTHING],
    ['all three', ['operational', 'finance', 'finops'], EVERYTHING],
  ])('%s', async (_name, permissions, expected) => {
    if (permissions.length > 0) await grantReportAccess(t.client, PERSON, ...permissions)
    expect(await whatOpens(as('developer'))).toEqual(expected)
  })
})

describe('what a role opens without a grant', () => {
  it('Admin: everything, the FinOps tab included', async () => {
    expect(await whatOpens(as('platform-admin', ADMIN))).toEqual(EVERYTHING)
  })

  it('Region admin: every region and Business Unit, but not the finance pack and not the FinOps tab', async () => {
    expect(await whatOpens(as('admin'))).toEqual(OPERATIONAL)
  })

  it('Region admin with a finops grant: everything', async () => {
    await grantReportAccess(t.client, PERSON, 'finops')
    expect(await whatOpens(as('admin'))).toEqual(EVERYTHING)
  })

  it('Manager: their own Business Units only', async () => {
    expect(await whatOpens(as('manager'))).toEqual({ ...NOTHING_EXTRA, tabs: ['region', 'cost-centre'] })
  })
})

describe('a Manager who also holds a finops grant keeps both', () => {
  const add = (session: Session, project: string) =>
    status(run(addMember, session, { method: 'POST', params: { id: project }, body: { teammate_id: MEMBER } }))

  it('reads everything and still manages their own team, and only that', async () => {
    await grantReportAccess(t.client, PERSON, 'finops')
    expect(await whatOpens(as('manager'))).toEqual(EVERYTHING)
    expect(await add(as('manager'), OTHER_PROJECT)).toBe(403)
    expect(await add(as('manager'), PROJECT)).toBe(200)
  })

  it('the grant alone changes nothing a person may write', async () => {
    await grantReportAccess(t.client, PERSON, 'finops')
    expect(await add(as('developer'), PROJECT)).toBe(403)
  })
})

describe('a finops grant that has ended closes access on the next request', () => {
  const grant = async () =>
    ((await run(grantRoute, as('platform-admin', ADMIN), { method: 'POST', body: { teammate_id: PERSON, permission: 'finops' } })) as { id: string }).id

  it('revoked in Settings', async () => {
    const grantId = await grant()
    expect(await whatOpens(as('developer'))).toEqual(EVERYTHING)
    await run(revokeRoute, as('platform-admin', ADMIN), { method: 'DELETE', params: { id: grantId } })
    expect(await whatOpens(as('developer'))).toEqual(NOTHING_EXTRA)
    const events = await t.client<{ event_type: string }[]>`
      SELECT event_type FROM audit_event
       WHERE subject_id = ${PERSON}::uuid AND event_type IN ('report-access-granted', 'report-access-revoked') ORDER BY ts_recorded, event_type`
    expect(events.map((e) => e.event_type)).toEqual(['report-access-granted', 'report-access-revoked'])
  })

  it('past its end date', async () => {
    const grantId = await grant()
    expect((await whatOpens(as('developer'))).finops).toBe(true)
    await t.client`UPDATE report_access_grant SET expires_at = now() - interval '1 second', granted_at = now() - interval '1 day' WHERE id = ${grantId}::uuid`
    expect(await whatOpens(as('developer'))).toEqual(NOTHING_EXTRA)
  })

  it('a finance grant left in place keeps what finance opens, and the FinOps tab closes', async () => {
    const grantId = await grant()
    await grantReportAccess(t.client, PERSON, 'finance')
    await run(revokeRoute, as('platform-admin', ADMIN), { method: 'DELETE', params: { id: grantId } })
    expect(await whatOpens(as('developer'))).toEqual({ ...NOTHING_EXTRA, tabs: ['region', 'finance'], finance: true })
  })
})

describe('the retired role', () => {
  it('opens nothing more than a Developer, should a session ever still carry it', async () => {
    expect(await whatOpens(as('finops'))).toEqual(await whatOpens(as('developer')))
    expect((await whatOpens(as('global-finops'))).finops).toBe(false)
    expect((await whatOpens(as('finance'))).finops).toBe(false)
  })
})
