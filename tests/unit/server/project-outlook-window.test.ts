// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { injectTestSession } from '../../helpers/auth'
import { resolveServerClock } from '../../../shared/reports/clock'
import type { Session } from '../../../server/utils/auth'
import type { ProjectOutlookResponse } from '../../../shared/schemas/project-outlook'

const U = (n: number) => `9a1e0000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`

const seen = vi.hoisted(() => ({
  budgetSpan: [] as unknown[],
  dailyWindow: [] as unknown[],
  daily: new Map<string, number>(),
  facts: { createdDay: '2026-01-01', endDay: null as string | null, firstSpendDay: '2026-01-05', ended: false },
}))

vi.mock('../../../server/db/request-rls', () => ({
  withRequestRls: async (_e: unknown, fn: (tx: unknown) => unknown) => fn({ execute: async () => [] }),
}))
vi.mock('../../../server/db/batched-reads', () => ({ batchedReads: (x: unknown) => x }))
vi.mock('../../../server/usage/consumption', () => ({
  requireProjectMembership: async () => ({ id: U(1), code: 'ATLAS', display_name: 'Atlas', region_id: U(9), access: 'member' }),
  findProjectForAdmin: async () => null,
}))
vi.mock('../../../server/usage/rollup-gate', () => ({ resolveProjectOwnGate: async () => null }))
vi.mock('../../../server/usage/project-outlook-reads', () => ({
  fetchProjectOutlookFacts: async () => seen.facts,
  fetchProjectBudgetHistory: async () => [],
  fetchProjectFrameBudget: async (_tx: unknown, _id: string, span: unknown) => {
    seen.budgetSpan.push(span)
    return { budgetUsd: 1000, approvalMonths: 1 }
  },
  fetchProjectOlderSpend: async () => ({ daily: new Map(), tools: [], kinds: [], dollarsIncomplete: null, unpricedMonths: [], lowerBound: false }),
}))
const floor = { archivedThrough: null, windowReachesBelow: false }
vi.mock('../../../server/usage/spend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../server/usage/spend')>()),
  spendDaily: async (_tx: unknown, q: { window: unknown }) => {
    seen.dailyWindow.push(q.window)
    return {
      rows: [...seen.daily].map(([day, usd]) => ({ key: day, label: day, dims: { day }, usd, tokens: 0, interactions: 0, measured: true, unpricedTokens: 0, unpricedRecords: 0, gaps: [], sources: [] })),
      floor,
    }
  },
  spendByToolBasis: async () => ({ rows: [], dollarsIncomplete: null, unpricedMonths: [], floor }),
  spendCube: async (_tx: unknown, q: { window: unknown }) => {
    seen.dailyWindow.push(q.window)
    const points = [...seen.daily.keys()].sort()
    return {
      cube: { axis: 'day', points, partial: null, projects: [], tools: [], models: [], kinds: [], people: [], unpriced_tools: [], cells: points.map((p, i) => [i, -1, 0, -1, -1, -1, seen.daily.get(p)!]) },
      floor,
      unpricedKinds: new Set<number>(),
      leftOutPrice: false,
      unpricedPoints: new Set<number>(),
      before: { usd: 0, unpriced: false },
    }
  },
  defaultProjectMoney: async () => new Map(),
  spendDefaultActivityMove: async () => null,
}))

const { default: meOutlook } = await import('../../../server/api/v1/me/projects/[code]/outlook.get')
const { default: reportsOutlook } = await import('../../../server/api/v1/reports/project/[code]/outlook.get')
vi.mock('../../../server/reporting/project-depth', () => ({
  resolveProjectReportsAdmission: async () => ({ project: { id: U(1), code: 'ATLAS', displayName: 'Atlas', regionId: U(9) } }),
}))
vi.mock('../../../server/auth/report-scope', () => ({ resolveReportGrants: async () => ({}) }))

const SESSION = { teammateId: U(5), email: 'dev@x.test', displayName: 'Dev', role: 'developer', regionId: U(9), orgPath: 'x' } as unknown as Session

const AT = '2026-12-03T10:00:00Z'

async function outlookAt(handler: unknown, url: string): Promise<ProjectOutlookResponse> {
  const e = {
    method: 'GET',
    path: url,
    context: { params: { code: 'ATLAS' }, serverClock: resolveServerClock(new Date(AT)) },
    node: {
      req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:3450', cookie: '' } },
      res: { statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, appendHeader() {}, get headersSent() { return false } },
    },
  }
  injectTestSession(e as never, SESSION)
  return (handler as (e: never) => Promise<ProjectOutlookResponse>)(e as never)
}

describe('the budget outlook answers for the page window', () => {
  beforeEach(() => {
    seen.budgetSpan = []
    seen.dailyWindow = []
    seen.facts = { createdDay: '2026-01-01', endDay: null, firstSpendDay: '2026-01-05', ended: false }
    seen.daily = new Map([['2026-11-10', 400], ['2026-11-20', 240], ['2026-12-01', 30]])
  })

  it.each([
    ['the member route', meOutlook],
    ['the reports route', reportsOutlook],
  ])('%s: ?month=2026-11 is November whole, against November budget, with no forecast', async (_n, handler) => {
    const o = await outlookAt(handler, '/x?month=2026-11')
    expect(o.frame).toMatchObject({ kind: 'month', from: '2026-11-01', to: '2026-11-30', days_total: 30, days_gone: 30, closed_month: '2026-11' })
    expect(o.sentence).toContain("used 64% of November's AI budget (")
    expect(o.forecast_end_usd).toBeNull()
    expect(o.chart.forecast).toBeNull()
    expect(o.budget_request_prefill).toBeNull()
    expect(o.requests).toBeNull()
    expect(seen.dailyWindow).toEqual([{ startIso: '2026-10-01T00:00:00.000Z', endIso: '2026-12-01T00:00:00.000Z' }])
    expect(seen.budgetSpan).toEqual([{ fromDay: '2026-11-01', toDay: '2026-11-30' }])
  })

  it('the current month, no month at all and a future month keep the live month frame', async () => {
    for (const url of ['/x', '/x?month=2026-12', '/x?month=2027-02']) {
      seen.budgetSpan = []
      const o = await outlookAt(meOutlook, url)
      expect(o.frame.closed_month, url).toBeUndefined()
      expect(o.frame.range_note, url).toBeUndefined()
      expect(o.frame.from, url).toBe('2026-12-01')
      expect(o.sentence, url).toContain("this month's AI budget")
      expect(seen.budgetSpan, url).toEqual([{ fromDay: '2026-12-01', toDay: '2026-12-31' }])
    }
  })

  it('a custom range keeps the live frame and names the month it answers for', async () => {
    const o = await outlookAt(meOutlook, '/x?from=2026-10-01&to=2026-11-20')
    expect(o.frame.closed_month).toBeUndefined()
    expect(o.frame.from).toBe('2026-12-01')
    expect(o.frame.range_note).toBe('This answers for December 2026, not for the range chosen above.')
  })

  it('for a project with an end date the note names the dates of its life, in UTC', async () => {
    seen.facts = { createdDay: '2026-03-10', endDay: '2026-09-30', firstSpendDay: '2026-02-27', ended: true }
    const o = await outlookAt(meOutlook, '/x?from=2026-10-01&to=2026-11-20')
    expect(o.frame).toMatchObject({ kind: 'project', from: '2026-02-27', to: '2026-09-30' })
    expect(o.frame.range_note).toBe("This answers for the project's life, Feb 27 to Sep 30, 2026, not for the range chosen above.")
  })
})
