// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'

const dialect = new PgDialect()
const sent: { sql: string; params: unknown[] }[] = []
let rows: Record<string, unknown>[] = []

const CARD = '9a1e0000-0000-4000-8000-0000000000d1'
const REGION = '9a1e0000-0000-4000-8000-0000000000b1'
const CLOCK = { now: '2026-12-22T10:00:00.000Z', today: '2026-12-22', settledThrough: '2026-12-21' }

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

const readCardRefresh = vi.fn()
vi.mock('../../../server/rate-refresh/view', async (original) => ({
  ...(await original<typeof import('../../../server/rate-refresh/view')>()),
  readCardRefresh: (...a: unknown[]) => readCardRefresh(...a),
}))

const { default: linesGet } = await import('../../../server/api/v1/admin/rate-cards/[id]/lines.get')

function session(role: string): Session {
  return {
    teammateId: '9a1e0000-0000-4000-8000-0000000000a1',
    email: 'rc-lines@x.test',
    displayName: 'Rc Lines',
    role,
    regionId: REGION,
    orgPath: 'x',
  } as Session
}

function call(role: string, id = CARD) {
  const url = `/api/v1/admin/rate-cards/${id}/lines`
  const e = {
    method: 'GET',
    path: url,
    context: { params: { id }, serverClock: CLOCK },
    node: {
      req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:3450' } },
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
  injectTestSession(e as never, session(role))
  return linesGet(e as never)
}

const OPUS = [
  { unit: 'cache-read', unit_qty: '1000000', unit_cost_usd: '0.20000000', model: 'claude-opus-5-5' },
  { unit: 'input', unit_qty: '1000000', unit_cost_usd: '4.00000000', model: 'claude-opus-5-5' },
  { unit: 'input', unit_qty: '1000000', unit_cost_usd: '3.00000000', model: null },
]

describe('GET /api/v1/admin/rate-cards/:id/lines', () => {
  beforeEach(() => {
    sent.length = 0
    rows = []
    readCardRefresh.mockReset()
  })

  const REFRESH = { reference_only: false, status: { kind: 'never' }, list: null, held: [] }
  const orgRows = OPUS.map((r, i) => ({
    ...r,
    hand_set_at: i === 1 ? '2026-12-03' : null,
    scope_key: 'anthropic:claude-code',
    org_wide: true,
    refreshable: true,
  }))

  it('gives an Admin the refresh parts of an organisation card, and when each line was set by hand', async () => {
    rows = orgRows
    readCardRefresh.mockResolvedValue(REFRESH)
    const res = await call('platform-admin')
    expect(res.refresh).toEqual(REFRESH)
    expect(res.lines.map((l) => l.hand_set_at)).toEqual([null, '2026-12-03', null])
    expect(readCardRefresh).toHaveBeenCalledWith(
      expect.anything(),
      { scope: 'anthropic:claude-code', refreshable: true, handSetModels: new Set(['claude-opus-5-5']) },
      CLOCK,
    )
  })

  it('gives a region admin the lines only: no refresh parts, no read of them', async () => {
    rows = orgRows
    expect(await call('admin')).toEqual({ rate_card_id: CARD, lines: OPUS })
    expect(readCardRefresh).not.toHaveBeenCalled()
  })

  it('gives no refresh parts for a region or Business Unit card', async () => {
    rows = orgRows.map((r) => ({ ...r, org_wide: false }))
    expect(await call('platform-admin')).toEqual({ rate_card_id: CARD, lines: OPUS })
    expect(readCardRefresh).not.toHaveBeenCalled()
  })

  it('an Admin reads every line of a card in one query, prices as stored, model by model with the model-less lines last', async () => {
    rows = OPUS
    const res = await call('platform-admin')
    expect(res).toEqual({ rate_card_id: CARD, lines: OPUS })
    expect(sent).toHaveLength(1)
    expect(sent[0]!.sql).toMatch(/FROM rate_card rc LEFT JOIN rate_line rl ON rl\.rate_card_id = rc\.id/)
    expect(sent[0]!.sql).toMatch(/ORDER BY rl\.model NULLS LAST, rl\.unit$/)
    expect(sent[0]!.params).toEqual([CLOCK.now, CARD, true, REGION])
    expect(sent.some((s) => /^(INSERT|UPDATE|DELETE)/i.test(s.sql))).toBe(false)
  })

  it('reads a card with no lines as an empty list, not as not found', async () => {
    rows = [{ unit: null, unit_qty: null, unit_cost_usd: null, model: null }]
    expect(await call('platform-admin')).toEqual({ rate_card_id: CARD, lines: [] })
  })

  it("bounds a region admin to global cards and their own region's, as the list does", async () => {
    rows = OPUS
    await call('admin')
    expect(sent[0]!.sql).toContain('rc.region_id IS NULL OR rc.region_id = $4::uuid')
    expect(sent[0]!.params).toEqual([CLOCK.now, CARD, false, REGION])
  })

  it('answers a card the caller cannot see, or that does not exist, with 404', async () => {
    rows = []
    await expect(call('admin')).rejects.toMatchObject({ statusCode: 404 })
  })

  it('refuses everyone who is not an admin before reading anything', async () => {
    for (const role of ['developer', 'manager', 'finance']) {
      await expect(call(role)).rejects.toMatchObject({ statusCode: 403 })
    }
    expect(sent).toEqual([])
  })

  it('refuses a malformed id with 400 before reading anything', async () => {
    await expect(call('platform-admin', 'not-a-uuid')).rejects.toMatchObject({ statusCode: 400 })
    expect(sent).toEqual([])
  })
})
