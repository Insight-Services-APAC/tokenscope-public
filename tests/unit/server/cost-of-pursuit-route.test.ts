// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import { resolveServerClock } from '../../../shared/reports/clock'
import type { CostOfPursuit } from '../../../shared/schemas/pursuit-outcome'

const REGION = '9a1e0000-0000-4000-8000-0000000000b1'

const state = vi.hoisted(() => ({
  rows: [] as { outcome: string | null; usd: string }[],
  denied: false,
  startMonth: 1,
  statements: [] as unknown[],
}))

vi.mock('../../../server/db/request-rls', () => ({
  withRequestRls: vi.fn(async (_e: unknown, cb: (tx: unknown) => unknown) =>
    cb({
      execute: async (q: unknown) => {
        state.statements.push(q)
        return state.rows
      },
    }),
  ),
}))
vi.mock('../../../server/auth/report-scope', () => ({
  requireReportScope: vi.fn(async () => {
    if (state.denied) throw Object.assign(new Error('Forbidden'), { statusCode: 403 })
    return { grants: {} }
  }),
}))
vi.mock('../../../server/reporting/report-cache', () => ({
  withReportCache: vi.fn(async (_e: unknown, _k: unknown, run: () => unknown) => run()),
  identityKey: () => 'k',
  normalizedQuery: () => 'q',
}))
vi.mock('../../../server/db/financial-year', () => ({ fyStartMonth: vi.fn(async () => state.startMonth) }))

const { default: handler } = await import('../../../server/api/v1/reports/finance/cost-of-pursuit.get')

const FINANCE: Session = {
  teammateId: '9a1e0000-0000-4000-8000-0000000000c1',
  email: 'fin@x.test',
  displayName: 'Fin',
  role: 'developer',
  regionId: REGION,
  orgPath: 'x',
}

function ev(query = '', at = '2026-12-03T10:00:00Z') {
  const url = '/x' + (query ? `?${query}` : '')
  const headers = { host: 'localhost:3450', origin: 'http://localhost:3450' }
  const e = {
    method: 'GET',
    path: url,
    context: { params: {}, serverClock: resolveServerClock(new Date(at)) },
    node: {
      req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, headers },
      res: { statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, headersSent: false },
    },
  }
  injectTestSession(e as never, FINANCE)
  return e as never
}
const call = (q = '', at?: string) => (handler as (e: never) => Promise<CostOfPursuit>)(ev(q, at))

beforeEach(() => {
  state.rows = []
  state.denied = false
  state.startMonth = 1
  state.statements = []
})

describe('GET /reports/finance/cost-of-pursuit', () => {
  it('groups pursuits by outcome, counting no outcome and not-decided as still open', async () => {
    state.rows = [
      { outcome: 'won', usd: '100' },
      { outcome: 'lost', usd: '40' },
      { outcome: null, usd: '10' },
      { outcome: 'not-decided', usd: '20' },
    ]
    const res = await call()
    expect(res.rows.map((r) => [r.outcome, r.pursuits, r.usageUsd])).toEqual([
      ['won', 1, 100],
      ['lost', 1, 40],
      ['withdrawn', 0, 0],
      ['open', 2, 30],
    ])
  })

  it('reads from the financial year start to the last settled day, both from the server', async () => {
    const jan = await call()
    expect([jan.yearLabel, jan.from, jan.to]).toEqual(['2026', '2026-01-01', '2026-12-02'])
    state.startMonth = 7
    const jul = await call()
    expect([jul.yearLabel, jul.from, jul.to, jul.settledThrough]).toEqual(['FY27', '2026-07-01', '2026-12-02', '2026-12-02'])
  })

  it('answers "no completed day yet" without reading usage on the first day of a financial year', async () => {
    state.startMonth = 7
    const res = await call('', '2026-07-01T10:00:00Z')
    expect(res.noCompletedDay).toBe(true)
    expect(res.yearLabel).toBe('FY27')
    expect(res.rows.every((r) => r.pursuits === 0)).toBe(true)
    expect(state.statements).toHaveLength(0)
  })

  it('is for finance readers only', async () => {
    state.denied = true
    await expect(call()).rejects.toMatchObject({ statusCode: 403 })
    expect(state.statements).toHaveLength(0)
  })

  it('refuses a region that is not a uuid', async () => {
    await expect(call('region=nope')).rejects.toBeTruthy()
  })
})
