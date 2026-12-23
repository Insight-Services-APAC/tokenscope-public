import { describe, expect, it, vi, beforeEach } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'

import { buildMonthRecap, previousMonthWindow } from '../../../server/usage/month-recap'
import { sessionEconomics } from '../../../server/usage/session-economics'

const daily = vi.fn()
const projects = vi.fn()
vi.mock('../../../server/usage/me-usage-window', () => ({
  teammateWindowDaily: (...a: unknown[]) => daily(...a),
  teammateWindowProjects: (...a: unknown[]) => projects(...a),
}))
vi.mock('../../../server/usage/rollup-gate', async (orig) => ({
  ...(await orig<typeof import('../../../server/usage/rollup-gate')>()),
  resolveRollupCoverage: vi.fn(async () => ({})),
  resolveClosedWindowGates: vi.fn(async (_tx: unknown, _c: unknown, ws: unknown[]) => ws.map(() => null)),
}))

const dialect = new PgDialect()
const T = '9a1e0000-0000-4000-8000-000000000001'

function fakeTx() {
  const queries: string[] = []
  const params: unknown[][] = []
  const tx = {
    execute: vi.fn(async (q: Parameters<PgDialect['sqlToQuery']>[0]) => {
      const built = dialect.sqlToQuery(q)
      queries.push(built.sql)
      params.push(built.params)
      return []
    }),
  }
  return { tx: tx as never, queries, params }
}

beforeEach(() => {
  daily.mockReset()
  projects.mockReset()
  projects.mockResolvedValue([])
})

describe('recap compares complete months', () => {

  it('the month before is the whole previous UTC month', () => {
    expect(previousMonthWindow('2026-11')).toEqual({ startIso: '2026-10-01T00:00:00.000Z', endIso: '2026-11-01T00:00:00.000Z' })
    expect(previousMonthWindow('2026-01')).toEqual({ startIso: '2025-12-01T00:00:00.000Z', endIso: '2026-01-01T00:00:00.000Z' })
  })

  it('a sparse month (usage only on its 3rd day) still compares with the complete month before, not its first 3 days', async () => {
    daily.mockImplementation(async (_tx: unknown, _id: string, w: { startIso: string }) =>
      w.startIso.startsWith('2026-11')
        ? { totalUsd: 10, frontierDay: '2026-11-03' }
        : { totalUsd: 100, frontierDay: '2026-10-31' },
    )
    const { tx } = fakeTx()
    const clock = { now: '2026-12-02T10:00:00.000Z', today: '2026-12-02', settledThrough: '2026-12-01' }
    const r = await buildMonthRecap(tx, T, clock)
    expect(r.show).toBe(true)
    const prevCall = daily.mock.calls.find((c) => (c[2] as { startIso: string }).startIso.startsWith('2026-10'))!
    expect(prevCall[2]).toEqual({ startIso: '2026-10-01T00:00:00.000Z', endIso: '2026-11-01T00:00:00.000Z' })
  })
})

describe('a month with usage that has no price', () => {
  it('says "at least", rounded down, also when none of it is on a project', async () => {
    daily.mockResolvedValue({ totalUsd: 12.608, activeDays: 12, frontierDay: '2026-11-30', unpriced: true })
    const { tx } = fakeTx()
    const r = await buildMonthRecap(tx, T, { now: '2026-12-02T10:00:00.000Z', today: '2026-12-02', settledThrough: '2026-12-01' })
    expect(r).toMatchObject({ show: true, total_usd: '12.60', change_pct: null })
    expect(r.show && r.habits.map((h) => h.id)).not.toContain('on-project')
    expect(r.show && r.sentence).toContain('You spent at least $12 on AI tools')
  })
})

describe('session statistics leave out disowned sessions, as the usage total does', () => {
  it('the economics query excludes open api-uncorroborated quarantine', async () => {
    const { tx, queries } = fakeTx()
    await sessionEconomics(tx, T, { startIso: '2026-11-01T00:00:00.000Z', endIso: '2026-12-01T00:00:00.000Z' })
    expect(queries[0]).toContain('session_quarantine')
    expect(queries[0]).toContain("'api-uncorroborated'")
    expect(queries[0]).toContain('resolved_at IS NULL')
  })
})

describe('a closed month reads its insights over its own UTC month', () => {
  it('the token cells cover the month and the one before, and the signals the month, with no SQL now()', async () => {
    daily.mockResolvedValue({ totalUsd: 10, activeDays: 12, frontierDay: '2026-11-30' })
    const { tx, queries, params } = fakeTx()
    await buildMonthRecap(tx, T, { now: '2026-12-02T10:00:00.000Z', today: '2026-12-02', settledThrough: '2026-12-01' })
    const cells = queries.findIndex((q) => q.includes('FROM attribution_aggregate'))
    const signals = queries.findIndex((q) => q.includes('FROM usage_signal_record'))
    expect(cells).toBeGreaterThanOrEqual(0)
    expect(signals).toBeGreaterThanOrEqual(0)
    for (const i of [cells, signals]) expect(queries[i]).not.toMatch(/now\(\)/i)
    expect(params[cells]).toEqual(expect.arrayContaining(['2026-10-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z']))
    expect(params[signals]).toEqual(expect.arrayContaining(['2026-11-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z']))
  })
})
