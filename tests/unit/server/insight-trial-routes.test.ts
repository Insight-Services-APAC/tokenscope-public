// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'

const dialect = new PgDialect()
const sent: Array<{ sql: string; params: unknown[] }> = []
vi.mock('../../../server/db/request-rls', () => ({
  withRequestRls: vi.fn(async (_e: unknown, fn: (tx: unknown) => unknown) =>
    fn({
      execute: async (q: Parameters<PgDialect['sqlToQuery']>[0]) => {
        const built = dialect.sqlToQuery(q)
        sent.push({ sql: built.sql, params: built.params })
        return built.sql.includes('RETURNING') ? [{ started_on: '2026-11-02' }] : []
      },
    }),
  ),
}))

const { default: tryPost } = await import('../../../server/api/v1/me/insights/[id]/try.post')
const { default: tryDelete } = await import('../../../server/api/v1/me/insights/[id]/try.delete')
const { default: ackPost } = await import('../../../server/api/v1/me/insights/[id]/ack.post')

const ME: Session = {
  teammateId: '9a1e0000-0000-4000-8000-0000000000a1',
  email: 'me@x.test',
  displayName: 'Me',
  role: 'teammate',
  regionId: '9a1e0000-0000-4000-8000-0000000000b1',
  orgPath: 'x',
} as Session

type Handler = (e: never) => Promise<unknown>

function ev(method: string, id: string) {
  const headers = { host: 'localhost:3450', origin: 'http://localhost:3450', 'content-type': 'application/json' }
  const e = {
    method,
    path: '/x',
    context: { params: { id } },
    node: {
      req: { method, url: '/x', socket: { remoteAddress: '127.0.0.1' }, headers },
      res: {
        _headers: {} as Record<string, string>,
        statusCode: 200,
        getHeader(n: string) { return this._headers[n.toLowerCase()] },
        setHeader(n: string, v: string) { this._headers[n.toLowerCase()] = v },
        removeHeader(n: string) { this._headers[n.toLowerCase()] = '' },
        get headersSent() { return false },
      },
    },
  }
  injectTestSession(e as never, ME)
  return e as never
}

describe('trying an insight', () => {
  beforeEach(() => {
    sent.length = 0
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-30T23:30:00Z'))
  })
  afterEach(() => vi.useRealTimers())

  it("starts on the server's UTC day, for the caller only, and keeps an earlier start", async () => {
    const r = await (tryPost as Handler)(ev('POST', 'frontier-overreliance'))
    expect(r).toEqual({ trying: 'frontier-overreliance', started_on: '2026-11-02' })
    expect(sent[0]!.sql).toContain('INSERT INTO insight_trial')
    expect(sent[0]!.sql).not.toMatch(/now\(\)|CURRENT_DATE/i)
    expect(sent[0]!.params).toEqual([ME.teammateId, 'frontier-overreliance', '2026-11-30'])
    expect(sent[0]!.sql).not.toContain('started_on = EXCLUDED')
  })

  it('refuses an unknown insight with 400 before touching the database', async () => {
    await expect((tryPost as Handler)(ev('POST', 'nope'))).rejects.toMatchObject({ statusCode: 400 })
    await expect((tryDelete as Handler)(ev('DELETE', 'nope'))).rejects.toMatchObject({ statusCode: 400 })
    expect(sent).toHaveLength(0)
  })

  it('stopping deletes only the caller\'s trial of that insight', async () => {
    await (tryDelete as Handler)(ev('DELETE', 'turn-churn'))
    expect(sent[0]!.sql).toContain('DELETE FROM insight_trial')
    expect(sent[0]!.params).toEqual([ME.teammateId, 'turn-churn'])
  })

  it("dismissing records the server's UTC month and ends any trial of it", async () => {
    await (ackPost as Handler)(ev('POST', 'turn-churn'))
    expect(sent[0]!.sql).toContain('INSERT INTO insight_ack')
    expect(sent[0]!.sql).not.toMatch(/now\(\)/i)
    expect(sent[0]!.params).toEqual([ME.teammateId, 'turn-churn', '2026-11'])
    expect(sent[1]!.sql).toContain('DELETE FROM insight_trial')
  })
})
