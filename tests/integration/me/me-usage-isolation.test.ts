// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { withRlsContext } from '../../../server/db/rls'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'

const probe = vi.hoisted(() => ({ opts: [] as Array<Record<string, unknown> | undefined> }))
vi.mock('../../../server/db/request-rls', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return {
    ...actual,
    withRequestRls: (_event: unknown, _fn: unknown, opts?: Record<string, unknown>) => {
      probe.opts.push(opts)
      return Promise.resolve(null)
    },
  }
})

let t: TestDb

const CTX = {
  userRegionId: '9a1e0000-0000-4000-8000-00000000000a',
  userOrgPath: 'apac',
  userRole: 'developer',
  userTeammateId: '9a1e0000-0000-4000-8000-0000000000f1',
}

async function isolationUnder(opts?: { isolationLevel: 'repeatable read' }): Promise<string> {
  let level = ''
  await withRlsContext(
    t.db,
    CTX,
    async (tx) => {
      const [row] = await tx.execute<{ level: string }>(
        sql`SELECT current_setting('transaction_isolation') AS level`,
      )
      level = row!.level
    },
    opts,
  )
  return level
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
}, 300_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('withRlsContext isolation', () => {
  it('actually puts the transaction in REPEATABLE READ', async () => {
    expect(await isolationUnder({ isolationLevel: 'repeatable read' })).toBe('repeatable read')
  })

  it('DEFAULTS to read committed', async () => {
    expect(await isolationUnder()).toBe('read committed')
  })
})

describe('the /me/usage route', () => {
  it('ASKS for the one snapshot', async () => {
    const mod = await import('../../../server/api/v1/me/usage.get')
    const handler = mod.default as unknown as (e: unknown) => Promise<unknown>
    const url = '/x'
    const e = {
      method: 'GET',
      path: url,
      context: { params: {} },
      node: {
        req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:3450' } },
        res: { statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, end() {} },
      },
    }
    injectTestSession(e as never, {
      teammateId: CTX.userTeammateId,
      email: 'gate@example.test',
      displayName: 'Gate',
      role: 'developer',
      regionId: CTX.userRegionId,
      orgPath: CTX.userOrgPath,
      issuedAt: new Date().toISOString(),
    } as unknown as Session)
    await handler(e)
    expect(probe.opts[0]).toEqual({ isolationLevel: 'repeatable read' })
  })
})
