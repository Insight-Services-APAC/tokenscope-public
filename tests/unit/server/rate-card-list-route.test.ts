// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'

const dialect = new PgDialect()
const sent: { sql: string; params: unknown[] }[] = []
let rows: Record<string, unknown>[] = []

vi.mock('../../../server/db/request-rls', () => ({
  withRequestRls: async (_e: unknown, fn: (tx: unknown) => Promise<unknown>) =>
    fn({
      execute: async (q: SQL) => {
        const built = dialect.sqlToQuery(q)
        sent.push({ sql: built.sql.replace(/\s+/g, ' ').trim(), params: built.params })
        return rows
      },
    }),
}))

const { default: listGet } = await import('../../../server/api/v1/admin/rate-cards/index.get')

const CLAUDE_CARD = '9a1e0000-0000-4000-8000-0000000000d1'
const COPILOT_CARD = '9a1e0000-0000-4000-8000-0000000000d2'
const REGION = '9a1e0000-0000-4000-8000-0000000000b1'
const CLOCK = { now: '2026-12-22T10:00:00.000Z', today: '2026-12-22', settledThrough: '2026-12-21' }

const row = (id: string, scope_key: string, held_count: string) => ({
  id,
  scope_key,
  region_id: null,
  region_code: null,
  cou_id: null,
  cou_name: null,
  cou_code: null,
  effective: '["2026-01-01 00:00:00+00","2099-01-01 00:00:00+00")',
  basis: 'list',
  provenance: {},
  version: 1,
  retired_at: null,
  line_count: '40',
  held_count,
})

function call(role: string) {
  const url = '/api/v1/admin/rate-cards'
  const e = {
    method: 'GET',
    path: url,
    context: { params: {}, serverClock: CLOCK },
    node: {
      req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:3450' } },
      res: { statusCode: 200, getHeader: () => undefined, setHeader: () => {}, removeHeader: () => {}, headersSent: false },
    },
  }
  const session = {
    teammateId: '9a1e0000-0000-4000-8000-0000000000a1',
    email: 'rc-list@x.test',
    displayName: 'Rc List',
    role,
    regionId: REGION,
    orgPath: 'x',
  } as Session
  injectTestSession(e as never, session)
  return listGet(e as never)
}

describe('GET /api/v1/admin/rate-cards, held prices', () => {
  beforeEach(() => {
    vi.stubEnv('NUXT_RATE_REFRESH_ENABLED', '')
    sent.length = 0
    rows = [row(CLAUDE_CARD, 'anthropic:claude-code', '3'), row(COPILOT_CARD, 'github:copilot-cli', '2')]
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('never asks the usage ledger about a card: for one nothing uses, that reads all of it', async () => {
    await call('platform-admin')
    expect(sent.length).toBeGreaterThan(0)
    expect(sent.map((q) => q.sql).join(' ')).not.toMatch(/attribution_record/)
  })

  it("counts them for an Admin in the list's one query, leaves Copilot's reference prices out, and sends the server's time", async () => {
    const res = await call('platform-admin')
    expect(res.now).toBe(CLOCK.now)
    expect(res.rate_cards.map((c) => [c.id, c.held_count])).toEqual([[CLAUDE_CARD, 3], [COPILOT_CARD, 0]])
    expect(sent).toHaveLength(1)
    expect(sent[0]!.sql).toContain('h.dismissed_at IS NULL')
    expect(sent[0]!.params).toEqual([true, CLOCK.now, true, REGION])
  })

  it('gives a region admin no count and does not ask the database for one', async () => {
    const res = await call('admin')
    expect(res.rate_cards).toHaveLength(2)
    expect(res.rate_cards.every((c) => !('held_count' in c))).toBe(true)
    expect(sent[0]!.params).toEqual([false, CLOCK.now, false, REGION])
  })

  it('gives no count while the refresh is off, when nothing can be decided', async () => {
    vi.stubEnv('NUXT_RATE_REFRESH_ENABLED', 'false')
    const res = await call('platform-admin')
    expect(res.rate_cards.every((c) => !('held_count' in c))).toBe(true)
    expect(sent[0]!.params).toEqual([false, CLOCK.now, true, REGION])
  })

  it('refuses everyone who is not an admin before reading anything', async () => {
    for (const role of ['developer', 'manager', 'finops']) {
      await expect(call(role)).rejects.toMatchObject({ statusCode: 403 })
    }
    expect(sent).toEqual([])
  })
})
