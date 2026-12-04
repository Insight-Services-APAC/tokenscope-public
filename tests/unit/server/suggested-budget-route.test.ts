// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import { resolveServerClock } from '../../../shared/reports/clock'

const REGION = '9a1e0000-0000-4000-8000-0000000000b1'
const P = (n: number) => `9a1e0000-0000-4000-8000-00000000010${n}`

const state = vi.hoisted(() => ({
  rows: [] as { id: string; created_day: string; end_day: string; first_spend_day: string | null; first_agent_day: string | null }[],
  spend: new Map<string, { costUsd: number }>(),
  agents: new Map<string, { daily: Map<string, number> }>(),
  agentArgs: null as unknown,
  statements: [] as unknown[],
  window: null as unknown,
  ids: null as unknown,
  spans: null as unknown,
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
vi.mock('../../../server/usage/complete-spend', () => ({
  completeProjectSpend: vi.fn(async (_tx: unknown, window: unknown, opts: { projectIds: string[]; spans: unknown }) => {
    state.window = window
    state.ids = opts.projectIds
    state.spans = opts.spans
    return state.spend
  }),
}))
vi.mock('../../../server/agent-cost/project-agent-totals', () => ({
  fetchAgentTotalsForProjects: vi.fn(async (...args: unknown[]) => {
    state.agentArgs = args.slice(1)
    return state.agents
  }),
}))

const { default: handler } = await import('../../../server/api/v1/pickers/suggested-budget.get')
const { suggestionFromMonthly, median } = await import('../../../server/projects/budget-suggestion')

const DEV: Session = {
  teammateId: '9a1e0000-0000-4000-8000-0000000000a1',
  email: 'dev@x.test',
  displayName: 'Dev',
  role: 'developer',
  regionId: REGION,
  orgPath: 'x',
}

function ev(query: string) {
  const headers = { host: 'localhost:3450', origin: 'http://localhost:3450' }
  const e = {
    method: 'GET',
    path: `/x?${query}`,
    context: { params: {}, serverClock: resolveServerClock(new Date('2026-12-03T10:00:00Z')) },
    node: {
      req: { method: 'GET', url: `/x?${query}`, socket: { remoteAddress: '127.0.0.1' }, headers },
      res: { _h: {} as Record<string, string>, statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, headersSent: false },
    },
  }
  injectTestSession(e as never, DEV)
  return e as never
}

const call = (q: string) => (handler as (e: never) => Promise<{ suggestion: Record<string, unknown> | null }>)(ev(q))
const Q = `type=billable&region_id=${REGION}`

const row = (n: number, over: Record<string, string | null> = {}) => ({
  id: P(n),
  created_day: '2026-01-01',
  end_day: '2026-03-31',
  first_spend_day: null as string | null,
  first_agent_day: null as string | null,
  ...over,
})

beforeEach(() => {
  state.rows = []
  state.spend = new Map()
  state.agents = new Map()
  state.agentArgs = null
  state.statements = []
  state.window = null
  state.ids = null
  state.spans = null
})

describe('GET /api/v1/pickers/suggested-budget', () => {
  it('refuses a missing or malformed type and region before any database work', async () => {
    for (const q of [`region_id=${REGION}`, 'type=billable', `type=nope&region_id=${REGION}`, 'type=billable&region_id=x']) {
      await expect(call(q)).rejects.toMatchObject({ statusCode: 400 })
    }
    expect(state.statements).toHaveLength(0)
  })

  it('names the region and the type in the one project statement', async () => {
    await call(`type=pursuit&region_id=${REGION}`)
    expect(state.statements).toHaveLength(1)
    const q = state.statements[0] as { queryChunks: unknown[] }
    expect(q.queryChunks).toContain(REGION)
    expect(q.queryChunks).toContain('pursuit')
  })

  it('asks for projects that ended on a settled day, not by now', async () => {
    await call(Q)
    const q = state.statements[0] as { queryChunks: unknown[] }
    const flat = JSON.stringify(q.queryChunks)
    expect(flat).toContain('2026-12-02')
    expect(flat).not.toContain('2026-12-03T10:00')
  })

  it('suggests nothing with fewer than three ended projects, and reads no spend', async () => {
    state.rows = [1, 2].map((n) => row(n))
    expect((await call(Q)).suggestion).toBeNull()
    expect(state.ids).toBeNull()
  })

  it("takes the median of each project's monthly average over its own span, and the range", async () => {
    state.rows = [1, 2, 3, 4].map((n) => row(n))
    state.spend = new Map([
      [P(1), { costUsd: 900 }],
      [P(2), { costUsd: 1800 }],
      [P(3), { costUsd: 2700 }],
      [P(4), { costUsd: 900 }],
    ])
    const { suggestion } = await call(Q)
    expect(suggestion).toEqual({ count: 4, median_usd: '457.00', min_usd: '304.00', max_usd: '913.00' })
    expect(state.window).toEqual({ startIso: '2026-01-01T00:00:00.000Z', endIso: '2026-04-01T00:00:00.000Z' })
    expect(state.ids).toEqual([P(1), P(2), P(3), P(4)])
  })

  it("counts a project's spend only in its own span, which starts at the first spend when that is before creation", async () => {
    state.rows = [
      row(1, { created_day: '2026-03-01', first_spend_day: '2026-01-01', end_day: '2026-03-31' }),
      row(2, { created_day: '2026-02-01', end_day: '2026-02-28' }),
      row(3, { created_day: '2026-06-01', end_day: '2026-06-30' }),
    ]
    state.spend = new Map(state.rows.map((r) => [r.id, { costUsd: 912.5 }]))
    await call(Q)
    expect(state.spans).toEqual([
      { projectId: P(1), startIso: '2026-01-01T00:00:00.000Z', endIso: '2026-04-01T00:00:00.000Z' },
      { projectId: P(2), startIso: '2026-02-01T00:00:00.000Z', endIso: '2026-03-01T00:00:00.000Z' },
      { projectId: P(3), startIso: '2026-06-01T00:00:00.000Z', endIso: '2026-07-01T00:00:00.000Z' },
    ])
    expect(state.window).toEqual({ startIso: '2026-01-01T00:00:00.000Z', endIso: '2026-07-01T00:00:00.000Z' })
  })

  it('divides a pre-creation project by its whole life, not by the days since creation', async () => {
    state.rows = [row(1, { created_day: '2026-03-01', first_spend_day: '2026-01-01' }), row(2), row(3)]
    state.spend = new Map(state.rows.map((r) => [r.id, { costUsd: 3000 }]))
    expect((await call(Q)).suggestion).toMatchObject({ min_usd: '1015.00' })
  })

  it("adds the agents' run cost inside each project's own span", async () => {
    state.rows = [1, 2, 3].map((n) => row(n))
    state.spend = new Map(state.rows.map((r) => [r.id, { costUsd: 900 }]))
    state.agents = new Map([[P(1), { daily: new Map([['2026-02-10', 600], ['2026-04-10', 9999]]) }]])
    const { suggestion } = await call(Q)
    expect(state.agentArgs).toEqual([[P(1), P(2), P(3)], '2026-01-01', '2026-03-31', '2026-12-02'])
    expect(suggestion).toEqual({ count: 3, median_usd: '304.00', min_usd: '304.00', max_usd: '507.00' })
  })

  it('leaves out projects that never spent before counting the three', async () => {
    state.rows = [1, 2, 3, 4, 5].map((n) => row(n))
    state.spend = new Map([
      [P(1), { costUsd: 900 }],
      [P(2), { costUsd: 900 }],
    ])
    expect((await call(Q)).suggestion).toBeNull()
    state.spend.set(P(3), { costUsd: 900 })
    expect((await call(Q)).suggestion).toMatchObject({ count: 3 })
  })

  it('gives no hint when the median rounds to nothing', async () => {
    state.rows = [1, 2, 3].map((n) => row(n))
    state.spend = new Map(state.rows.map((r) => [r.id, { costUsd: 0.4 }]))
    expect((await call(Q)).suggestion).toBeNull()
  })
})

describe('suggestionFromMonthly', () => {
  it('needs three', () => {
    expect(suggestionFromMonthly([1, 2])).toBeNull()
    expect(suggestionFromMonthly([100, 300, 200])).toEqual({ count: 3, median_usd: '200.00', min_usd: '100.00', max_usd: '300.00' })
  })
  it('is null when the median rounds to $0', () => {
    expect(suggestionFromMonthly([0.1, 0.2, 0.3])).toBeNull()
  })
  it('averages the middle two for an even count', () => {
    expect(median([1, 2, 3, 4])).toBe(2.5)
  })
})
