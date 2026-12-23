// @vitest-environment node
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  ADMIN_ONLY,
  DIRECT_REGION_CHECKS,
  NO_REGION_CHECK,
  REPO_ROOT,
  REGION_CHECK_HELPERS,
  adminRouteMethod,
  adminRouteSource,
  adminWriteRoutes,
  loadAdminRoute,
  regionChecksIn,
} from '../../helpers/admin-write-routes'
import { routeEvent } from '../../integration/helpers/route-event'
import type { Session } from '../../../server/utils/auth'

const touchedDb = vi.hoisted(() => vi.fn())
vi.mock('../../../server/db', async (original) => ({
  ...(await original<typeof import('../../../server/db')>()),
  getDb: () => {
    touchedDb()
    throw new Error('the route read the database before it refused')
  },
}))

const REGION_ADMIN = {
  teammateId: '9a1e0000-0000-4000-8000-000000000101',
  email: 'region-admin@x.test',
  displayName: 'Region Admin',
  role: 'admin',
  regionId: '9a1e0000-0000-4000-8000-000000000102',
  orgPath: 'a',
  issuedAt: '2026-12-01T00:00:00.000Z',
} as unknown as Session
const ID = '9a1e0000-0000-4000-8000-000000000103'

const ROUTES = adminWriteRoutes()
const SCOPED = ROUTES.filter((r) => !(r in NO_REGION_CHECK))
const ADMIN_ONLY_ROUTES = ROUTES.filter((r) => NO_REGION_CHECK[r] === ADMIN_ONLY)

describe('every admin write route checks the region, or says why it need not', () => {
  it('reads the routes from disk', () => {
    expect(ROUTES.length).toBeGreaterThan(90)
    expect(SCOPED).toContain('org-units.post.ts')
  })

  it.each(SCOPED)('%s calls a region check', (route) => {
    expect(
      regionChecksIn(adminRouteSource(route)),
      `${route} has no region check: a region admin could write in another region. Call requireRegionScope, or add the route to NO_REGION_CHECK with the reason it needs none.`,
    ).not.toEqual([])
  })

  it('lists no route that is gone, none twice over, and a reason for each', () => {
    for (const [route, reason] of Object.entries(NO_REGION_CHECK)) {
      expect(ROUTES, route).toContain(route)
      if (reason !== ADMIN_ONLY)
        expect(regionChecksIn(adminRouteSource(route)), `${route} has a region check now: take it off the list`).toEqual([])
      expect(reason.length, route).toBeGreaterThan(20)
    }
  })

  it.each(Object.entries(REGION_CHECK_HELPERS))('%s makes the region check itself', (name, file) => {
    const source = readFileSync(join(REPO_ROOT, file), 'utf8')
    const body = source.slice(source.indexOf(`function ${name}(`))
    expect(source).toContain(`function ${name}(`)
    expect(body.slice(0, body.indexOf('\n}\n'))).toMatch(/requireRegionScope(OrNotFound)?\(|assertProjectScope\(/)
  })

  it('assertProjectScope, which assertProjectScopeOrManager relies on, makes the region check', () => {
    const source = readFileSync(join(REPO_ROOT, 'server/auth/project-scope.ts'), 'utf8')
    const body = source.slice(source.indexOf('function assertProjectScope('))
    expect(body.slice(0, body.indexOf('\n}\n'))).toMatch(/requireRegionScope\(/)
  })

  it('keeps the own-region filter in the two routes that check it in SQL', () => {
    expect(adminRouteSource('usage-flags/[id]/resolve.post.ts')).toContain('OR region_id = ${session.regionId}::uuid)')
    const send = adminRouteSource('alerts/send.post.ts')
    expect(send).toContain('await visibleCondition(tx, body.kind, body.subjectKey)')
    expect(send).toContain('OR t.region_id = ${session.regionId}::uuid')
  })
})

describe('the check notices a removed region check', () => {
  const names = [...DIRECT_REGION_CHECKS, ...Object.keys(REGION_CHECK_HELPERS)]
  const without = (source: string) =>
    names.reduce((s, name) => s.replace(new RegExp(`(await )?(?<![\\w.])${name}\\(`, 'g'), 'void ('), source)

  it.each(SCOPED)('%s with its calls taken out, its imports left in', (route) => {
    expect(regionChecksIn(without(adminRouteSource(route)))).toEqual([])
  })

  it('does not take an import or a comment for a call', () => {
    expect(regionChecksIn("import { requireRegionScope } from 'x'\n// requireRegionScope(event, id)\n")).toEqual([])
    expect(regionChecksIn('  await requireRegionScope(event, id)\n')).toEqual(['requireRegionScope'])
  })
})

describe('the Admin-only routes refuse a region admin before they read anything', () => {
  beforeAll(() => {
    vi.stubEnv('NUXT_PREVIEW_FEATURES', 'm365-copilot,ai-budget')
  })
  afterAll(() => {
    vi.unstubAllEnvs()
  })

  it.each(ADMIN_ONLY_ROUTES)('%s', async (route) => {
    touchedDb.mockClear()
    const handler = await loadAdminRoute(route)
    const params = Object.fromEntries([...route.matchAll(/\[(\w+)\]/g)].map((m) => [m[1]!, ID]))
    const event = routeEvent({ method: adminRouteMethod(route), session: REGION_ADMIN, params, body: {} })
    await expect((async () => handler(event))()).rejects.toMatchObject({ statusCode: 403 })
    expect(touchedDb).not.toHaveBeenCalled()
  }, 60_000)
})
