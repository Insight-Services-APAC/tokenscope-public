// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import handler from '../../../server/api/v1/admin/worker-runs/index.get'

let t: TestDb
let regionId: string
let ouId: string
let adminId: string
let devId: string

function ev(opts: { session: Session; query?: Record<string, string> }) {
  const qs = opts.query ? `?${new URLSearchParams(opts.query).toString()}` : ''
  const headers: Record<string, string> = {}
  const e = {
    path: `/api/v1/admin/worker-runs${qs}`,
    node: {
      req: {
        method: 'GET',
        url: `/api/v1/admin/worker-runs${qs}`,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { ...headers, 'content-type': 'application/json' }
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
  return e as unknown as Parameters<typeof handler>[0]
}

const admin = (): Session => ({ teammateId: adminId, email: 'wrs-admin@x.test', displayName: 'Admin', role: 'admin', regionId, orgPath: 'wrs.svc' })
const dev = (): Session => ({ teammateId: devId, email: 'wrs-dev@x.test', displayName: 'Dev', role: 'developer', regionId, orgPath: 'wrs.svc' })

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000)

type SummaryEntry = { workerName: string; runs: number; p50Ms: number | null; maxMs: number | null; busyMs: number }

async function getSummary(): Promise<SummaryEntry[]> {
  const out = (await handler(ev({ session: admin(), query: { summary: '24h' } }))) as { summary: SummaryEntry[] }
  return out.summary
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'wrs-r', displayName: 'WRS R' }).returning()
  regionId = r!.id
  const [o] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'wrs.svc', code: 'wrs-svc', displayName: 'Svc', unitType: 'bu' })
    .returning()
  ouId = o!.id
  const [a] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-wrs-admin', email: 'wrs-admin@x.test', role: 'admin', regionId, orgUnitId: ouId })
    .returning()
  adminId = a!.id
  const [d] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-wrs-dev', email: 'wrs-dev@x.test', role: 'developer', regionId, orgUnitId: ouId })
    .returning()
  devId = d!.id

  await t.db.insert(schema.workerRun).values([
    { workerName: 'alpha', status: 'success', startedAt: hoursAgo(1), finishedAt: hoursAgo(1), durationMs: 100 },
    { workerName: 'alpha', status: 'success', startedAt: hoursAgo(2), finishedAt: hoursAgo(2), durationMs: 200 },
    { workerName: 'alpha', status: 'success', startedAt: hoursAgo(3), finishedAt: hoursAgo(3), durationMs: 300 },
    { workerName: 'alpha', status: 'skipped', startedAt: hoursAgo(1), finishedAt: hoursAgo(1), durationMs: 0 },
    { workerName: 'alpha', status: 'running', startedAt: hoursAgo(0.5), finishedAt: null, durationMs: null },
    { workerName: 'alpha', status: 'success', startedAt: hoursAgo(25), finishedAt: hoursAgo(25), durationMs: 9_999 },
    { workerName: 'beta', status: 'success', startedAt: hoursAgo(4), finishedAt: hoursAgo(4), durationMs: 100 },
    { workerName: 'beta', status: 'failure', startedAt: hoursAgo(5), finishedAt: hoursAgo(5), durationMs: 400 },
    { workerName: 'gamma', status: 'failure', startedAt: hoursAgo(6), finishedAt: hoursAgo(3), durationMs: null },
    { workerName: 'delta', status: 'skipped', startedAt: hoursAgo(1), finishedAt: hoursAgo(1), durationMs: 0 },
  ])
}, 180_000)

afterAll(async () => { await stopTestDb(t) }, 30_000)

describe('GET /admin/worker-runs?summary=24h', () => {
  it('a developer is rejected 403 (gate unchanged from the list mode)', async () => {
    await expect(handler(ev({ session: dev(), query: { summary: '24h' } }))).rejects.toMatchObject({ statusCode: 403 })
  })

  it('summary mode returns { summary } only; default mode returns the list with no summary', async () => {
    const summaryOut = (await handler(ev({ session: admin(), query: { summary: '24h' } }))) as Record<string, unknown>
    expect(Object.keys(summaryOut).sort()).toEqual(['summary'])

    const listOut = (await handler(ev({ session: admin() }))) as Record<string, unknown>
    expect(listOut).toMatchObject({ total: expect.any(Number), limit: 50, offset: 0 })
    expect(Array.isArray(listOut.runs)).toBe(true)
    expect(listOut).not.toHaveProperty('summary')
  })

  it('excludes skipped, running and stale rows; aggregates the counted set right', async () => {
    const alpha = (await getSummary()).find((s) => s.workerName === 'alpha')
    expect(alpha).toEqual({ workerName: 'alpha', runs: 3, p50Ms: 200, maxMs: 300, busyMs: 600 })
  })

  it('failures count, and p50 interpolates on an even set (percentile_cont)', async () => {
    const beta = (await getSummary()).find((s) => s.workerName === 'beta')
    expect(beta).toEqual({ workerName: 'beta', runs: 2, p50Ms: 250, maxMs: 400, busyMs: 500 })
  })

  it('a reaped run (NULL duration) falls back to finished-started for busy time (r3-M3)', async () => {
    const gamma = (await getSummary()).find((s) => s.workerName === 'gamma')
    const threeHoursMs = 3 * 60 * 60 * 1000
    expect(gamma).toBeDefined()
    expect(gamma!.runs).toBe(1)
    expect(gamma!.busyMs).toBeGreaterThanOrEqual(threeHoursMs - 5_000)
    expect(gamma!.busyMs).toBeLessThanOrEqual(threeHoursMs + 5_000)
    expect(gamma!.p50Ms).toBe(gamma!.busyMs)
    expect(gamma!.maxMs).toBe(gamma!.busyMs)
  })

  it('a worker with only excluded rows has NO entry (the em-dash case, not zeros)', async () => {
    expect((await getSummary()).some((s) => s.workerName === 'delta')).toBe(false)
  })

  it('rejects a summary window the contract does not offer', async () => {
    await expect(handler(ev({ session: admin(), query: { summary: '7d' } }))).rejects.toMatchObject({ statusCode: 400 })
  })
})
