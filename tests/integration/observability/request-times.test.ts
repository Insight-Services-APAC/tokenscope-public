// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import * as schema from '../../../drizzle/schema'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import listHandler from '../../../server/api/v1/admin/diagnostics/request-times/index.get'
import hoursHandler from '../../../server/api/v1/admin/diagnostics/request-times/hours.get'
import { dropOldRequestRecord, recordServed, resetRequestRecord, saveRequestRecord, setServingBuild } from '../../../server/observability/request-record'
import type { RequestTimesResponse, RouteHoursResponse } from '../../../shared/observability/request-times'

const HOUR_MS = 3_600_000
const OLD = '1.0.12+oldbuild'
const NEW = '1.0.13+newbuild'

let t: TestDb
let regionId: string
const ids: Partial<Record<Session['role'], string>> = {}

async function ask<T>(handler: unknown, role: Session['role'], query = ''): Promise<T> {
  const path = `/api/v1/admin/diagnostics/request-times${query}`
  const event = {
    method: 'GET',
    path,
    context: {},
    node: {
      req: { method: 'GET', url: path, headers: {}, socket: { remoteAddress: '127.0.0.1' } },
      res: { statusCode: 200, headersSent: false, getHeader: () => undefined, setHeader: () => undefined, removeHeader: () => undefined },
    },
  } as unknown as Parameters<typeof injectTestSession>[0]
  injectTestSession(event, {
    teammateId: ids[role]!, email: `rt-${role}@example.invalid`, displayName: role, role, regionId, orgPath: 'rt.svc',
  })
  return (handler as (e: unknown) => Promise<T>)(event)
}

const thisHour = () => Math.floor(Date.now() / HOUR_MS) * HOUR_MS
async function served(build: string, route: string, ms: number, times: number, hoursAgo: number) {
  for (let i = 0; i < times; i++) recordServed({ route, ms, status: 200 }, thisHour() - hoursAgo * HOUR_MS)
  await saveRequestRecord(t.db, build)
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [region] = await t.db.insert(schema.region).values({ code: 'rt-r', displayName: 'RT' }).returning()
  regionId = region!.id
  const [unit] = await t.db.insert(schema.orgUnit)
    .values({ regionId, path: 'rt.svc', code: 'rt-svc', displayName: 'Svc', unitType: 'bu', isCostOwningUnit: true }).returning()
  for (const role of ['admin', 'platform-admin'] as const) {
    const [row] = await t.db.insert(schema.teammate)
      .values({ entraOid: `oid-rt-${role}`, email: `rt-${role}@example.invalid`, role, regionId, orgUnitId: unit!.id }).returning()
    ids[role] = row!.id
  }
}, 180_000)
afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)
beforeEach(async () => {
  resetRequestRecord()
  setServingBuild(null)
  await t.client`TRUNCATE request_time_hour, request_error_hour`
  await t.client`DELETE FROM worker_run`
})

describe('page and request times', () => {
  it('adds up what several servers save for one hour, and compares the last two builds', async () => {
    await served(OLD, '/projects/[code]', 1_700, 30, 50)
    await served(NEW, '/projects/[code]', 4_200, 15, 2)
    await served(NEW, '/projects/[code]', 4_200, 15, 2)
    await served(NEW, '/', 9_000, 1, 1)
    const res = await ask<RequestTimesResponse>(listHandler, 'platform-admin')
    expect(res.recording).toBe(true)
    expect([res.current?.build, res.previous?.build]).toEqual([NEW, OLD])
    expect(res.routes.map((r) => r.route)).toEqual(['/projects/[code]', '/'])
    const [project] = res.routes
    expect(project!.page).toBe(true)
    expect(project!.current!.requests).toBe(30)
    expect(Math.abs(project!.current!.p95Ms / 4_200 - 1)).toBeLessThan(0.055)
    expect(Math.abs(project!.previous!.p50Ms / 1_700 - 1)).toBeLessThan(0.055)
  })

  it('calls the build that answers the current one, when two started within one hour or one was rolled back', async () => {
    await served(OLD, '/', 100, 20, 0)
    await served(NEW, '/', 900, 20, 0)
    for (const [own, other] of [[OLD, NEW], [NEW, OLD]] as const) {
      setServingBuild(own)
      const res = await ask<RequestTimesResponse>(listHandler, 'platform-admin')
      expect([res.current?.build, res.previous?.build]).toEqual([own, other])
    }
  })

  it('counts each build over its own last 7 days', async () => {
    await served(OLD, '/usage', 100, 5, 24 * 12)
    await served(OLD, '/usage', 900, 20, 24 * 3)
    await served(NEW, '/usage', 900, 20, 1)
    const res = await ask<RequestTimesResponse>(listHandler, 'platform-admin')
    expect(res.routes[0]!.previous!.requests).toBe(20)
  })

  it('shows a failure of the last 24 hours by class, and drops an older one', async () => {
    const now = Date.now()
    recordServed({ route: 'GET /api/v1/me/home', ms: 5, status: 500, error: new RangeError('someone@example.invalid') }, now)
    recordServed({ route: 'GET /api/v1/me/home', ms: 5, status: 500, error: new RangeError('x') }, now - 30 * HOUR_MS)
    recordServed({ route: 'GET /api/v1/me/home', ms: 5, status: 500, error: new RangeError('x') }, thisHour() - 23 * HOUR_MS - 60_000)
    await saveRequestRecord(t.db, NEW)
    recordServed({ route: 'GET /api/v1/me/home', ms: 5, status: 500, error: new RangeError('y') }, now)
    await saveRequestRecord(t.db, NEW)
    const res = await ask<RequestTimesResponse>(listHandler, 'platform-admin')
    expect(res.current).toBeNull()
    expect(res.recentErrors.map((e) => [e.route, e.errorClass, e.errors])).toEqual([['GET /api/v1/me/home', 'RangeError', 2]])
    expect(res.routes).toEqual([{ route: 'GET /api/v1/me/home', page: false, current: null, previous: null, errors: 2 }])
  })

  it('gives one route by hour with the jobs that ran a minute or more in it, split at the hour', async () => {
    await served(NEW, '/usage', 300, 4, 3)
    await served(NEW, '/usage', 300, 2, 100)
    const hour = thisHour() - 3 * HOUR_MS
    const at = (minutes: number) => new Date(hour + minutes * 60_000).toISOString()
    await t.client`
      INSERT INTO worker_run (worker_name, status, started_at, finished_at) VALUES
        ('usage-rollup', 'success', ${at(-20)}::timestamptz, ${at(10)}::timestamptz),
        ('usage-rollup', 'success', ${at(30)}::timestamptz, ${at(32)}::timestamptz),
        ('session-gc', 'success', ${at(5)}::timestamptz, ${at(5.5)}::timestamptz)`
    const res = await ask<RouteHoursResponse>(hoursHandler, 'platform-admin', '/hours?route=%2Fusage')
    expect(res.hours).toHaveLength(1)
    expect(res.hours[0]).toMatchObject({ hour: new Date(hour).toISOString(), build: NEW, requests: 4, jobs: [{ worker: 'usage-rollup', minutes: 12 }] })
  })

  it('shows a job that is still running beside this hour', async () => {
    await served(NEW, '/usage', 300, 1, 1)
    await t.client`INSERT INTO worker_run (worker_name, status, started_at) VALUES ('usage-rollup', 'running', ${new Date(thisHour() - 40 * 60_000).toISOString()}::timestamptz)`
    const res = await ask<RouteHoursResponse>(hoursHandler, 'platform-admin', '/hours?route=%2Fusage')
    expect(res.hours[0]!.jobs).toEqual([{ worker: 'usage-rollup', minutes: 40 }])
  })

  it('deletes hours older than 28 days and no others', async () => {
    await served(OLD, '/usage', 300, 1, 24 * 29)
    await served(NEW, '/usage', 300, 1, 24 * 27)
    recordServed({ route: '/usage', ms: 1, status: 500 }, thisHour() - 24 * 29 * HOUR_MS)
    await saveRequestRecord(t.db, OLD)
    await dropOldRequestRecord(t.db)
    const [left] = await t.client<{ times: number; errors: number }[]>`
      SELECT (SELECT COUNT(*)::int FROM request_time_hour) AS times, (SELECT COUNT(*)::int FROM request_error_hour) AS errors`
    expect(left).toEqual({ times: 1, errors: 0 })
  })

  it("is for an Admin of the whole organisation only", async () => {
    await expect(ask(listHandler, 'admin')).rejects.toMatchObject({ statusCode: 403 })
    await expect(ask(hoursHandler, 'admin', '/hours?route=%2Fusage')).rejects.toMatchObject({ statusCode: 403 })
  })
})
