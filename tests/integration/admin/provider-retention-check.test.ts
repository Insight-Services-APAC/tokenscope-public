// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { consola } from 'consola'
import type { WorkerDispatchResult } from '../../../server/workers/dispatch'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { injectTestSession, type Session } from '../../helpers/auth'
import checkRetention from '../../../server/api/v1/admin/provider-retention/check.post'
import * as schema from '../../../drizzle/schema'

const dispatchOverride = vi.hoisted(() => ({ next: null as null | ((onRunStart?: (runId: string) => void) => Promise<unknown>) }))
vi.mock('../../../server/workers/dispatch', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../server/workers/dispatch')>()
  return {
    ...real,
    dispatchWorker: (...args: Parameters<typeof real.dispatchWorker>) => {
      const next = dispatchOverride.next
      dispatchOverride.next = null
      return next ? next(args[3]) : real.dispatchWorker(...args)
    },
  }
})

let t: TestDb
let regionId = ''
let adminId = ''
let regionAdminId = ''

function ev(opts: { session: Session; origin?: string }) {
  const headers: Record<string, string> = {
    host: 'localhost:3450',
    origin: opts.origin ?? 'http://localhost:3450',
    'content-type': 'application/json',
    'user-agent': 'vitest-agent',
  }
  const e = {
    method: 'POST',
    path: '/x',
    context: { params: {} },
    node: {
      req: { method: 'POST', url: '/x', socket: { remoteAddress: '10.1.2.3' }, get headers() { return headers } },
      res: {
        _headers: {} as Record<string, string | string[]>, statusCode: 200,
        getHeader(n: string) { return this._headers[n.toLowerCase()] },
        setHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        removeHeader(n: string) { this._headers[n.toLowerCase()] = '' },
        appendHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        get headersSent() { return false },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], opts.session)
  return e as unknown as Parameters<typeof checkRetention>[0]
}
const platformAdmin = (): Session => ({ teammateId: adminId, email: 'pa@x.test', displayName: 'PA', role: 'platform-admin', regionId, orgPath: 'd.svc' })
const regionAdmin = (): Session => ({ teammateId: regionAdminId, email: 'ra@x.test', displayName: 'RA', role: 'admin', regionId, orgPath: 'd.svc' })

async function runs() {
  return t.client<{ status: string; result: Record<string, unknown> | null }[]>`
    SELECT status, result FROM worker_run WHERE worker_name = 'archive-provider-lane'`
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'prc-r', displayName: 'PRC R' }).returning()
  regionId = r!.id
  const [o] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'd.svc', code: 'd-svc', displayName: 'Svc', unitType: 'bu' }).returning()
  const [a] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-prc-a', email: 'pa@x.test', role: 'platform-admin', regionId, orgUnitId: o!.id }).returning()
  adminId = a!.id
  const [b] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-prc-b', email: 'ra@x.test', role: 'admin', regionId, orgUnitId: o!.id }).returning()
  regionAdminId = b!.id
}, 180_000)

afterAll(async () => {
  delete process.env.PROVIDER_LANE_ARCHIVE_ENABLED
  await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM worker_run`
})

describe('POST /admin/provider-retention/check', () => {
  it('a region admin is refused and nothing runs', async () => {
    await expect(checkRetention(ev({ session: regionAdmin() }))).rejects.toMatchObject({ statusCode: 403 })
    expect(await runs()).toHaveLength(0)
  })

  it('a cross-origin POST is refused and nothing runs', async () => {
    await expect(checkRetention(ev({ session: platformAdmin(), origin: 'http://evil.test' }))).rejects.toBeTruthy()
    expect(await runs()).toHaveLength(0)
  })

  it('runs the archiver as a dry run even with retiring switched on, recorded as a run and audited', async () => {
    process.env.PROVIDER_LANE_ARCHIVE_ENABLED = 'true'
    try {
      const out = (await checkRetention(ev({ session: platformAdmin() }))) as WorkerDispatchResult | { started: true }
      if ('started' in out) {
        for (let i = 0; i < 120 && (await runs()).every((r) => r.status === 'running'); i++) await new Promise((r) => setTimeout(r, 500))
      } else {
        expect(out.worker).toBe('archive-provider-lane')
        expect((out.result as { enabled: boolean }).enabled).toBe(false)
      }
      const recorded = await runs()
      expect(recorded).toHaveLength(1)
      expect(recorded[0]!.status).toBe('success')
      expect(recorded[0]!.result?.enabled).toBe(false)
      const retired = await t.client`SELECT month FROM provider_usage_retired_month`
      expect(retired).toHaveLength(0)
      const [audit] = await t.client<{ actor_teammate_id: string; payload: Record<string, unknown> }[]>`
        SELECT actor_teammate_id::text AS actor_teammate_id, payload FROM audit_event
         WHERE event_type = 'admin-run-worker' ORDER BY ts_recorded DESC LIMIT 1`
      expect(audit?.actor_teammate_id).toBe(adminId)
      expect(audit?.payload).toMatchObject({ worker: 'archive-provider-lane', dryRun: true })
    } finally {
      delete process.env.PROVIDER_LANE_ARCHIVE_ENABLED
    }
  }, 90_000)

  it('a check that outlives the quick answer returns 202 at once with its run id, and a later failure is logged, not thrown', async () => {
    let fail: (e: Error) => void = () => {}
    dispatchOverride.next = (onRunStart) => {
      onRunStart?.('9a1e0000-0000-4000-8000-0000000000a1')
      return new Promise((_, reject) => { fail = reject })
    }
    const warn = vi.spyOn(consola, 'warn').mockImplementation(() => {})
    try {
      const e = ev({ session: platformAdmin() })
      const out = await checkRetention(e)
      expect(out).toEqual({ started: true, runId: '9a1e0000-0000-4000-8000-0000000000a1' })
      expect((e as unknown as { node: { res: { statusCode: number } } }).node.res.statusCode).toBe(202)
      fail(new Error('the database went away'))
      await new Promise((r) => setTimeout(r, 0))
      expect(warn).toHaveBeenCalledWith('[provider-retention] the check failed:', 'the database went away')
    } finally {
      warn.mockRestore()
    }
  }, 20_000)

  it('a check already running answers 409 at once, not 202', async () => {
    dispatchOverride.next = () => Promise.reject(Object.assign(new Error('Conflict'), { statusCode: 409 }))
    await expect(checkRetention(ev({ session: platformAdmin() }))).rejects.toMatchObject({ statusCode: 409 })
  })
})
