// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'

const dialect = new PgDialect()
const sent: Array<{ sql: string; params: unknown[] }> = []

const ME = '9a1e0000-0000-4000-8000-0000000000a1'
const OTHER = '9a1e0000-0000-4000-8000-0000000000a2'
const INSTANCE = '9a1e0000-0000-4000-8000-0000000000c1'
const MINE_SESSION = '9a1e0000-0000-4000-8000-000000000011'

const SMALL_SESSION = '9a1e0000-0000-4000-8000-000000000012'
const KEYS = [
  { id: MINE_SESSION, legacy: false },
  { id: SMALL_SESSION, legacy: false },
]
const SPANS = [
  { id: MINE_SESSION, instance_id: INSTANCE, first_at: '2026-11-30T23:10:00.000Z', last_at: '2026-12-01T15:40:00.000Z', cost_usd: '41.008' },
  { id: SMALL_SESSION, instance_id: null, first_at: '2026-12-01T18:00:00.000Z', last_at: '2026-12-01T18:05:00.000Z', cost_usd: '0.006' },
]
const PART_ROWS = [
  { id: MINE_SESSION, project_code: 'HARBOUR', project_display_name: 'Harbour Portal', cost: '30.004' },
  { id: MINE_SESSION, project_code: null, project_display_name: null, cost: '11.004' },
  { id: SMALL_SESSION, project_code: null, project_display_name: null, cost: '0.006' },
]

const WINDOW_ROWS = [
  { id: MINE_SESSION, window_idx: 40, cost: '10.002' },
  { id: MINE_SESSION, window_idx: 41, cost: '31.006' },
]
let windowRows: Array<Record<string, unknown>> = WINDOW_ROWS

vi.mock('../../../server/db/request-rls', () => ({
  withRequestRls: vi.fn(async (_e: unknown, fn: (tx: unknown) => unknown) =>
    fn({
      execute: async (q: Parameters<PgDialect['sqlToQuery']>[0]) => {
        const built = dialect.sqlToQuery(q)
        sent.push({ sql: built.sql, params: built.params })
        if (built.sql.includes('instance_attestation')) return [{ instance_id: INSTANCE, display_name: 'Work laptop' }]
        if (built.sql.includes('window_idx')) return windowRows
        if (built.sql.includes('WITH cells')) return PART_ROWS
        if (built.sql.includes('MIN(s.first_event)')) return SPANS
        return KEYS
      },
    }),
  ),
}))

const readSpend = vi.fn(async (_tx: unknown, _who: string, _window: { startIso: string; endIso: string }) => ({ windowUsd: '55.27', totalUsd: 55.269, unpriced: false }))
vi.mock('../../../server/usage/me-recent-spend', () => ({ meRecentSpend: readSpend }))

const { default: dayGet } = await import('../../../server/api/v1/me/usage/day.get')

function session(teammateId: string): Session {
  return {
    teammateId,
    email: 'me@x.test',
    displayName: 'Me',
    role: 'teammate',
    regionId: '9a1e0000-0000-4000-8000-0000000000b1',
    orgPath: 'x',
  } as Session
}

function ev(query: string, who = ME) {
  const headers = { host: 'localhost:3450', origin: 'http://localhost:3450' }
  const url = `/api/v1/me/usage/day?${query}`
  const e = {
    method: 'GET',
    path: url,
    context: { params: {} },
    node: {
      req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, headers },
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
  injectTestSession(e as never, session(who))
  return e as never
}

type Handler = (e: never) => Promise<unknown>
const call = (query: string, who = ME) => (dayGet as Handler)(ev(query, who)) as Promise<Record<string, unknown>>

describe('GET /api/v1/me/usage/day', () => {
  beforeEach(() => {
    sent.length = 0
    windowRows = WINDOW_ROWS
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-08T12:00:00Z'))
  })
  afterEach(() => vi.useRealTimers())

  it("returns the caller's sessions with the observed span, the split by project and the day's cost", async () => {
    const r = await call('day=2026-12-01')
    expect(r).toMatchObject({
      day: '2026-12-01',
      still_filling: false,
      truncated: false,
      sessions: [
        {
          session_id: MINE_SESSION,
          device_name: 'Work laptop',
          first_at: '2026-11-30T23:10:00.000Z',
          last_at: '2026-12-01T15:40:00.000Z',
          cost_usd: '41.01',
          projects: [
            { project_code: 'HARBOUR', cost_usd: '30.004000' },
            { project_code: null, cost_usd: '11.004000' },
          ],
        },
        { session_id: SMALL_SESSION, device_name: null, cost_usd: '0.00', under_cent: true },
      ],
    })
  })

  it('gives each session its 15-minute windows with usage, from midnight UTC, and none when it had none', async () => {
    const r = (await call('day=2026-12-01')) as { sessions: Array<{ session_id: string; windows: Array<{ start_min: number; cost_usd: string }> }> }
    expect(r.sessions[0]!.windows).toEqual([
      { start_min: 600, cost_usd: '10.002000' },
      { start_min: 615, cost_usd: '31.006000' },
    ])
    expect(r.sessions[1]!.windows).toEqual([])
  })

  it('reads the windows in one grouped statement over the one day, for the shown sessions, with the same session match', async () => {
    await call('day=2026-12-01')
    const reads = sent.filter((s) => s.sql.includes('window_idx'))
    expect(reads).toHaveLength(1)
    expect(reads[0]!.sql).toMatch(/GROUP BY 1, 2/)
    expect(reads[0]!.sql).toContain('ar.claude_session_id = ANY(')
    expect(reads[0]!.params).toContain('2026-12-01T00:00:00.000Z')
    expect(reads[0]!.params).toContain('2026-12-02T00:00:00.000Z')
    expect(reads[0]!.params.flat()).toContain(MINE_SESSION)
  })

  it('rounds the total once from full precision, not from rounded sessions', async () => {
    const r = await call('day=2026-12-01')
    expect(r.total_usd).toBe('41.01')
    expect(r.sessions as Array<{ cost_usd: string }>).toHaveLength(2)
  })

  it("binds the caller's own teammate id in every statement and never a teammate sent in the query", async () => {
    await call(`day=2026-12-01&teammate_id=${OTHER}&teammateId=${OTHER}`)
    expect(sent.length).toBeGreaterThan(1)
    for (const s of sent) {
      expect(s.params).toContain(ME)
      expect(s.params).not.toContain(OTHER)
    }
  })

  it('bounds the read to the one UTC day and reads no clock of its own', async () => {
    await call('day=2026-12-01')
    const ledger = sent.find((s) => s.sql.includes('attribution_record'))!
    expect(ledger.params).toContain('2026-12-01T00:00:00.000Z')
    expect(ledger.params).toContain('2026-12-02T00:00:00.000Z')
    expect(ledger.sql).not.toMatch(/now\(\)|CURRENT_DATE/i)
  })

  it("carries the day's whole amount, read for the caller over the one UTC day, and up to now for today", async () => {
    expect(await call(`day=2026-12-01&teammate_id=${OTHER}`)).toMatchObject({ day_usd: '55.27' })
    expect(readSpend.mock.lastCall!.slice(1, 3)).toEqual([ME, { startIso: '2026-12-01T00:00:00.000Z', endIso: '2026-12-02T00:00:00.000Z' }])
    await call('day=2026-12-08')
    expect(readSpend.mock.lastCall![2]).toEqual({ startIso: '2026-12-08T00:00:00.000Z', endIso: '2026-12-08T12:00:00.000Z' })
  })

  it('rounds the day down when some of it has no price', async () => {
    readSpend.mockResolvedValueOnce({ windowUsd: '55.27', totalUsd: 55.269, unpriced: true })
    expect(await call('day=2026-12-01')).toMatchObject({ day_usd: '55.26', rest_usd: '14.25', day_incomplete: true })
  })

  it('rounds an incomplete session, the sessions and the day down together, and a complete one as before', async () => {
    windowRows = [{ ...WINDOW_ROWS[0]!, unpriced: true }]
    readSpend.mockResolvedValueOnce({ windowUsd: '41.02', totalUsd: 41.018, unpriced: false })
    const r = await call('day=2026-12-01')
    expect((r.sessions as Array<{ cost_usd: string; incomplete?: true }>).map((s) => [s.cost_usd, s.incomplete])).toEqual([['41.00', true], ['0.00', undefined]])
    expect(r).toMatchObject({ total_usd: '41.01', day_usd: '41.01', day_incomplete: true })
  })

  it("labels today's day as still filling", async () => {
    expect(await call('day=2026-12-08')).toMatchObject({ day: '2026-12-08', still_filling: true })
  })

  it('accepts the oldest day of the 90-day chart and refuses the one before it', async () => {
    await expect(call('day=2026-09-09')).resolves.toMatchObject({ day: '2026-09-09' })
    sent.length = 0
    await expect(call('day=2026-09-08')).rejects.toMatchObject({ statusCode: 400 })
    expect(sent).toHaveLength(0)
  })

  it.each(['2026-12-09', '2026-02-31', '2026-12-1', 'yesterday', '', '2026-12-01T00:00:00Z'])(
    'refuses day=%s with 400 before touching the database',
    async (day) => {
      await expect(call(`day=${day}`)).rejects.toMatchObject({ statusCode: 400 })
      expect(sent).toHaveLength(0)
    },
  )

  it('refuses a request with no day', async () => {
    await expect(call('')).rejects.toMatchObject({ statusCode: 400 })
  })
})
