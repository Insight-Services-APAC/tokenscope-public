// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import overviewHandler from '../../../server/api/v1/admin/overview.get'
import projectsHandler from '../../../server/api/v1/admin/projects.get'
import type { AdminOverview } from '../../../shared/admin/overview'


let t: TestDb
let regionA = ''
let regionB = ''
let adminA = ''
let adminB = ''
let platform = ''

function ev(session: Session, url = '/api/v1/admin/overview') {
  const e = {
    method: 'GET',
    path: url,
    context: { params: {} },
    node: {
      req: {
        method: 'GET',
        url,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() { return { 'content-type': 'application/json' } },
      },
      res: {
        _headers: {} as Record<string, string | string[]>,
        statusCode: 200,
        getHeader(n: string) { return this._headers[n.toLowerCase()] },
        setHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        removeHeader(n: string) { this._headers[n.toLowerCase()] = '' },
        appendHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        get headersSent() { return false },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as unknown as Parameters<typeof overviewHandler>[0]
}

const sessionFor = (teammateId: string, role: string, regionId: string, orgPath: string): Session =>
  ({ teammateId, email: `${teammateId}@x.test`, displayName: 'Admin', role, regionId, orgPath }) as Session

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const mk = async (code: string) => {
    const [r] = await t.db.insert(schema.region).values({ code, displayName: `Region ${code}` }).returning()
    const [o] = await t.db
      .insert(schema.orgUnit)
      .values({ regionId: r!.id, path: `${code}.svc`, code: `${code}-svc`, displayName: code, unitType: 'bu', isCostOwningUnit: true })
      .returning()
    return { region: r!.id, unit: o!.id }
  }
  const a = await mk('ovw_a')
  const b = await mk('ovw_b')
  regionA = a.region
  regionB = b.region
  const person = async (email: string, role: string, at: { region: string; unit: string }) => {
    const [tm] = await t.db
      .insert(schema.teammate)
      .values({ entraOid: `oid-${email}`, email, role, regionId: at.region, orgUnitId: at.unit })
      .returning()
    return tm!.id
  }
  adminA = await person('ovw-admin-a@x.test', 'admin', a)
  adminB = await person('ovw-admin-b@x.test', 'admin', b)
  platform = await person('ovw-platform@x.test', 'platform-admin', a)
  await person('ovw-dev-a1@x.test', 'developer', a)
  await person('ovw-dev-b1@x.test', 'developer', b)
  await person('ovw-dev-b2@x.test', 'developer', b)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('admin overview route', () => {
  it('a region admin sees their own region, named, and only its people', async () => {
    const a = (await overviewHandler(ev(sessionFor(adminA, 'admin', regionA, 'ovw_a.svc')))) as AdminOverview
    const b = (await overviewHandler(ev(sessionFor(adminB, 'admin', regionB, 'ovw_b.svc')))) as AdminOverview
    expect(a.scope).toEqual({ kind: 'region', regionId: regionA, name: 'Region ovw_a' })
    expect(b.scope.regionId).toBe(regionB)
    expect(a.facts.teammates).toBe(3)
    expect(b.facts.teammates).toBe(3)
    expect(a.facts.teammates + b.facts.teammates).toBeLessThanOrEqual(6)
  })

  it('a platform admin sees every region in one scope', async () => {
    const p = (await overviewHandler(ev(sessionFor(platform, 'platform-admin', regionA, 'ovw_a.svc')))) as AdminOverview
    expect(p.scope).toEqual({ kind: 'all', regionId: null, name: 'all regions' })
    expect(p.facts.teammates).toBeGreaterThanOrEqual(6)
  })

  it('the org setup row is for a platform admin only, and a region admin is never given it', async () => {
    const a = (await overviewHandler(ev(sessionFor(adminA, 'admin', regionA, 'ovw_a.svc')))) as AdminOverview
    expect(a.needs.map((n) => n.key)).not.toContain('org-setup')
    const p = (await overviewHandler(ev(sessionFor(platform, 'platform-admin', regionA, 'ovw_a.svc')))) as AdminOverview
    expect(p.needs.map((n) => n.key)).toContain('org-setup')
  })

  it('device usage last seen is null for a region with no usage, and the settled day is the server clock\'s', async () => {
    const a = (await overviewHandler(ev(sessionFor(adminA, 'admin', regionA, 'ovw_a.svc')))) as AdminOverview
    expect(a.flow.usageLastSeen).toBeNull()
    expect(a.flow.flowing).toBe(false)
    const yesterday = new Date(Date.parse(a.checkedAt) - 86_400_000).toISOString().slice(0, 10)
    expect(a.flow.settledThrough).toBe(yesterday)
  })

  describe('the finance code count', () => {
    const need = (o: AdminOverview) => o.needs.find((n) => n.key === 'finance-code')
    const as = (id: string, role: string, region: string, path: string) => overviewHandler(ev(sessionFor(id, role, region, path))) as Promise<AdminOverview>
    afterEach(async () => { await t.client.unsafe(`UPDATE org_unit SET finance_code = NULL`) })

    it('is hidden while no Business Unit has a finance code at all', async () => {
      expect(need(await as(adminA, 'admin', regionA, 'ovw_a.svc'))).toBeUndefined()
      expect(need(await as(platform, 'platform-admin', regionA, 'ovw_a.svc'))).toBeUndefined()
    })

    it('counts the units without a code, scoped to the region, and links to that region; a region with no codes is nudged once any region has one', async () => {
      await t.client.unsafe(`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
        VALUES ('${regionA}', 'ovw_a.two', 'ovw_a-two', 'two', 'bu', true), ('${regionB}', 'ovw_b.two', 'ovw_b-two', 'two', 'bu', true)`)
      await t.client.unsafe(`UPDATE org_unit SET finance_code = '4410' WHERE code = 'ovw_a-svc'`)
      const a = need(await as(adminA, 'admin', regionA, 'ovw_a.svc'))!
      expect(a).toMatchObject({ count: 1, label: '1 Business Unit has no finance code', action: { to: `/admin/regions/${regionA}` } })
      // why(invariant): once any unit in the installation has a code, a region with none is nudged too.
      expect(need(await as(adminB, 'admin', regionB, 'ovw_b.svc'))).toMatchObject({ count: 2, action: { to: `/admin/regions/${regionB}` } })
      const p = need(await as(platform, 'platform-admin', regionA, 'ovw_a.svc'))!
      expect(p).toMatchObject({ count: 3, label: '3 Business Units have no finance code', action: { to: '/admin/regions' } })
      await t.client.unsafe(`DELETE FROM org_unit WHERE code IN ('ovw_a-two', 'ovw_b-two')`)
    })

    it('is hidden once every unit in scope has a code, and retired units are not counted', async () => {
      await t.client.unsafe(`UPDATE org_unit SET finance_code = '4410' WHERE code = 'ovw_a-svc'`)
      expect(need(await as(adminA, 'admin', regionA, 'ovw_a.svc'))).toBeUndefined()
      await t.client.unsafe(`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit, retired_at)
        VALUES ('${regionA}', 'ovw_a.old', 'ovw_a-old', 'old', 'bu', true, now())`)
      expect(need(await as(adminA, 'admin', regionA, 'ovw_a.svc'))).toBeUndefined()
      await t.client.unsafe(`DELETE FROM org_unit WHERE code = 'ovw_a-old'`)
    })
  })

  it('refuses a developer', async () => {
    const [dev] = await t.db.select().from(schema.teammate).where((await import('drizzle-orm')).eq(schema.teammate.email, 'ovw-dev-a1@x.test'))
    await expect(overviewHandler(ev(sessionFor(dev!.id, 'developer', regionA, 'ovw_a.svc')))).rejects.toMatchObject({ statusCode: 403 })
  })

  it('a provider read is good only when every expected source was pulled, whatever the worker run says', async () => {
    await t.client.unsafe(`
      INSERT INTO provider_org (provider, external_org_id, display_name, reconciliation_mode)
      VALUES ('anthropic','ovw-org-1','Org 1','reconciled'), ('anthropic','ovw-org-2','Org 2','reconciled')`)
    await t.client.unsafe(`
      INSERT INTO worker_run (worker_name, status, finished_at, result)
      VALUES ('analytics-poll','success', now(), '{"orgsConsidered":2,"orgsPolled":1}'::jsonb)`)
    await t.client.unsafe(`
      INSERT INTO provider_source_observation (kind, source, observed_at)
      VALUES ('pull','anthropic-analytics-api:ovw-org-1', now())`)
    const p1 = (await overviewHandler(ev(sessionFor(platform, 'platform-admin', regionA, 'ovw_a.svc')))) as AdminOverview
    expect(p1.flow.providers).toMatchObject([{ provider: 'anthropic', label: 'Anthropic', lastGoodRead: null, sourcesExpected: 2, sourcesPulled: 1 }])
    expect(p1.flow.flowing).toBe(false)
    await t.client.unsafe(`
      INSERT INTO provider_source_observation (kind, source, observed_at)
      VALUES ('pull','anthropic-analytics-api:ovw-org-2', now() - interval '2 hours')`)
    const p2 = (await overviewHandler(ev(sessionFor(platform, 'platform-admin', regionA, 'ovw_a.svc')))) as AdminOverview
    const read = p2.flow.providers[0]!.lastGoodRead
    expect(read).not.toBeNull()
    expect(Date.parse(p2.checkedAt) - Date.parse(read!)).toBeGreaterThan(90 * 60_000)
  })

  it('GitHub is read only when both the pooled bill and the usage pull of every enterprise were pulled', async () => {
    await t.client.unsafe(`
      INSERT INTO provider_enterprise (provider, external_id, display_name, reconciliation_mode)
      VALUES ('github','ovw-ent','Ent','reconciled')`)
    const ent = (await t.client.unsafe(`SELECT id::text AS id FROM provider_enterprise WHERE external_id = 'ovw-ent'`))[0]!.id
    await t.client.unsafe(`
      INSERT INTO provider_source_observation (kind, source, observed_at)
      VALUES ('pull','copilot-pool-bill:${ent}', now())`)
    const gh = async () =>
      ((await overviewHandler(ev(sessionFor(platform, 'platform-admin', regionA, 'ovw_a.svc')))) as AdminOverview).flow.providers.find((p) => p.provider === 'github')!
    expect((await gh()).lastGoodRead).toBeNull()
    await t.client.unsafe(`
      INSERT INTO provider_source_observation (kind, source, observed_at)
      VALUES ('pull','github-usage:ovw-ent', now())`)
    expect((await gh()).lastGoodRead).not.toBeNull()
  })

  it('the go-live checklist and adoption funnel count the viewer region only, and the funnel adds up to Teammates', async () => {
    const unit = (await t.client`
      SELECT id::text AS id FROM org_unit WHERE region_id = ${regionB}::uuid AND is_cost_owning_unit AND retired_at IS NULL LIMIT 1`)[0]
    await t.db.insert(schema.project).values({
      code: 'OVW-GL-1', codeHash: 'ovw-gl-hash-1', displayName: 'No budget yet', type: 'client', regionId: regionB, costOwningUnitId: unit!.id,
    })
    const a = (await overviewHandler(ev(sessionFor(adminA, 'admin', regionA, 'ovw_a.svc')))) as AdminOverview
    const b = (await overviewHandler(ev(sessionFor(adminB, 'admin', regionB, 'ovw_b.svc')))) as AdminOverview
    const budgets = (o: AdminOverview) => o.goLive.lines.find((l) => l.key === 'budgets')!
    expect(budgets(a)).toMatchObject({ done: false, label: 'No active projects yet' })
    expect(budgets(b)).toMatchObject({ done: false, label: '1 active project has no budget', action: { to: '/admin/projects?status=active&budget=none' } })
    expect(a.goLive.done).toBe(a.goLive.lines.filter((l) => l.done).length)
    expect(a.goLive.total).toBe(a.goLive.lines.length)
    for (const o of [a, b]) {
      expect(o.adoption.units.reduce((n, u) => n + u.people, 0)).toBe(o.facts.teammates)
    }

    const [ended] = await t.db.insert(schema.project).values({
      code: 'OVW-GL-2', codeHash: 'ovw-gl-hash-2', displayName: 'Budget ended', type: 'client', regionId: regionB, costOwningUnitId: unit!.id,
    }).returning()
    const [audit] = await t.db.insert(schema.auditEvent).values({ eventType: 'allocation-created', actorSystem: 'test', payload: {} }).returning()
    await t.db.insert(schema.allocation).values({
      scopeType: 'project', scopeId: ended!.id, budgetUsd: '500.00', effective: '[2025-01-01,2025-02-01)', allocationKind: 'baseline', auditEventId: audit!.id,
    })
    const b2 = (await overviewHandler(ev(sessionFor(adminB, 'admin', regionB, 'ovw_b.svc')))) as AdminOverview
    expect(budgets(b2).label).toBe('2 active projects have no budget')
    const all = (await overviewHandler(ev(sessionFor(platform, 'platform-admin', regionA, 'ovw_a.svc')))) as AdminOverview
    expect(budgets(all).action).toEqual({ label: 'Fix', to: '/admin/projects?status=active&budget=none&region=all' })
  })

  it('the budget Fix link lists exactly the projects the checklist counts, for an Admin of all regions and for a region admin', async () => {
    const unitA = (await t.client`
      SELECT id::text AS id FROM org_unit WHERE region_id = ${regionA}::uuid AND is_cost_owning_unit AND retired_at IS NULL LIMIT 1`)[0]
    await t.db.insert(schema.project).values({
      code: 'OVW-GL-3', codeHash: 'ovw-gl-hash-3', displayName: 'Region A, no budget', type: 'client', regionId: regionA, costOwningUnitId: unitA!.id,
    })
    const budgets = (o: AdminOverview) => o.goLive.lines.find((l) => l.key === 'budgets')!
    const counted = (o: AdminOverview) => Number(/^(\d+) active/.exec(budgets(o).label)?.[1] ?? 0)
    const followLikeTheProjectsPage = async (session: Session, o: AdminOverview) => {
      const q = new URLSearchParams(budgets(o).action!.to.split('?')[1])
      if (!q.has('region')) q.set('region', session.regionId!)
      q.set('limit', '200')
      return (await projectsHandler(ev(session, `/api/v1/admin/projects?${q}`) as never)) as { projects: { code: string; region_id: string; cost_owning_unit_id: string; is_authorised: boolean }[]; total: number }
    }

    const platformSession = sessionFor(platform, 'platform-admin', regionA, 'ovw_a.svc')
    const all = (await overviewHandler(ev(platformSession))) as AdminOverview
    const allListed = await followLikeTheProjectsPage(platformSession, all)
    expect(counted(all)).toBe(3)
    expect(allListed.total).toBe(counted(all))
    expect(new Set(allListed.projects.map((p) => p.region_id))).toEqual(new Set([regionA, regionB]))
    expect(allListed.projects.find((p) => p.code === 'OVW-GL-3')).toMatchObject({ cost_owning_unit_id: unitA!.id, is_authorised: true })

    const adminBSession = sessionFor(adminB, 'admin', regionB, 'ovw_b.svc')
    const b = (await overviewHandler(ev(adminBSession))) as AdminOverview
    const bListed = await followLikeTheProjectsPage(adminBSession, b)
    expect(counted(b)).toBe(2)
    expect(bListed.total).toBe(counted(b))
    expect(bListed.projects.every((p) => p.region_id === regionB)).toBe(true)

    await expect(projectsHandler(ev(adminBSession, '/api/v1/admin/projects?region=all') as never)).rejects.toMatchObject({ statusCode: 403 })
  })
})
