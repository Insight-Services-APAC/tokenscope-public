// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import fyGet from '../../../server/api/v1/admin/settings/financial-year.get'
import fyPut from '../../../server/api/v1/admin/settings/financial-year.put'
import clockGet from '../../../server/api/v1/clock.get'
import { fyStartMonth } from '../../../server/db/financial-year'

let t: TestDb
let regionId: string
let adminId: string
let devId: string

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  delete process.env.NUXT_FY_START_MONTH
  const [r] = await t.db.insert(schema.region).values({ code: 'fy-r', displayName: 'FY R' }).returning()
  regionId = r!.id
  const [o] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'fy.svc', code: 'fy-svc', displayName: 'Svc', unitType: 'bu' }).returning()
  const [a] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-fy-admin', email: 'fy-admin@x.test', displayName: 'Fay Admin', role: 'platform-admin', regionId, orgUnitId: o!.id }).returning()
  adminId = a!.id
  const [d] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-fy-dev', email: 'fy-dev@x.test', role: 'developer', regionId, orgUnitId: o!.id }).returning()
  devId = d!.id
}, 120_000)

afterAll(async () => {
  delete process.env.NUXT_FY_START_MONTH
  await stopTestDb(t)
}, 30_000)

const admin = (): Session => ({ teammateId: adminId, email: 'fy-admin@x.test', displayName: 'Fay Admin', role: 'platform-admin', regionId, orgPath: 'fy.svc' })
const plainAdmin = (): Session => ({ ...admin(), role: 'admin' })
const developer = (): Session => ({ teammateId: devId, email: 'fy-dev@x.test', displayName: 'Dev', role: 'developer', regionId, orgPath: 'fy.svc' })

function ev(opts: { method: string; body?: unknown; session: Session }) {
  const e = {
    method: opts.method,
    path: '/x',
    context: { params: {} },
    node: {
      req: {
        method: opts.method,
        url: '/x',
        body: opts.body,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { host: 'localhost:3450', origin: 'http://localhost:3450', 'content-type': 'application/json' }
        },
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
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], opts.session)
  return e as unknown as Parameters<typeof fyGet>[0]
}

describe('financial year start setting', () => {
  it('with nothing set the year starts in January', async () => {
    expect(await fyGet(ev({ method: 'GET', session: plainAdmin() }))).toMatchObject({ start_month: 1, source: 'install-default' })
    const c = (await clockGet(ev({ method: 'GET', session: developer() }))) as { financial: { startMonth: number; quarter: { label: string } } }
    expect(c.financial.startMonth).toBe(1)
    expect(c.financial.quarter.label).toMatch(/^Q[1-4] \d{4}$/)
  })

  it('the environment sets the install default and a bad value falls back to January', async () => {
    process.env.NUXT_FY_START_MONTH = '7'
    try {
      expect(await fyGet(ev({ method: 'GET', session: plainAdmin() }))).toMatchObject({ start_month: 7, install_default_month: 7, source: 'install-default' })
      process.env.NUXT_FY_START_MONTH = '13'
      expect(await fyGet(ev({ method: 'GET', session: plainAdmin() }))).toMatchObject({ start_month: 1 })
    } finally {
      delete process.env.NUXT_FY_START_MONTH
    }
  })

  it('only a platform admin saves it, only months 1 to 12 are accepted, and the saved value wins over the environment and reaches the clock', async () => {
    await expect(fyPut(ev({ method: 'PUT', body: { start_month: 7 }, session: plainAdmin() }))).rejects.toMatchObject({ statusCode: 403 })
    await expect(fyPut(ev({ method: 'PUT', body: { start_month: 7 }, session: developer() }))).rejects.toMatchObject({ statusCode: 403 })
    for (const bad of [0, 13, 6.5, '7']) {
      await expect(fyPut(ev({ method: 'PUT', body: { start_month: bad }, session: admin() }))).rejects.toMatchObject({ statusCode: 400 })
    }
    process.env.NUXT_FY_START_MONTH = '4'
    try {
      await fyPut(ev({ method: 'PUT', body: { start_month: 7 }, session: admin() }))
      expect(await fyGet(ev({ method: 'GET', session: plainAdmin() }))).toMatchObject({ start_month: 7, install_default_month: 4, source: 'admin' })
      expect(await fyStartMonth(t.db as never)).toBe(7)
    } finally {
      delete process.env.NUXT_FY_START_MONTH
    }
    const c = (await clockGet(ev({ method: 'GET', session: developer() }))) as { financial: { startMonth: number; yearStartLabel: string }; settledThrough: string; today: string }
    expect(c.financial).toMatchObject({ startMonth: 7, yearStartLabel: '1 Jul' })
    expect(c.today).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(c.settledThrough < c.today).toBe(true)
  })

  it('the change is audited with the month before and after', async () => {
    await fyPut(ev({ method: 'PUT', body: { start_month: 10 }, session: admin() }))
    const [changed] = [...(await t.db.execute<{ payload: { from: number; to: number } }>(sql`SELECT payload FROM audit_event WHERE event_type = 'financial-year-setting-updated' ORDER BY ts_recorded DESC, id DESC LIMIT 1`))]
    expect(changed!.payload).toEqual({ from: 7, to: 10 })
  })
})
