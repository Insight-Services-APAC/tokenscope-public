// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

const reads = vi.hoisted(() => ({
  windows: [] as { startIso: string; endIso: string }[],
  outlookRanges: [] as ({ from: string; to: string } | null)[],
  membership: null as unknown,
  admin: null as unknown,
  lowerBound: false,
  usd: 420,
}))

vi.mock('../../../server/usage/consumption', () => ({
  requireProjectMembership: vi.fn(async () => reads.membership),
  findProjectForAdmin: vi.fn(async () => reads.admin),
}))
vi.mock('../../../server/usage/rollup-gate', () => ({ resolveProjectOwnGate: vi.fn(async () => null) }))
vi.mock('../../../server/usage/project-detail', () => ({
  fetchUntaggedPressure: vi.fn(async (_tx: unknown, _id: string, w: { startIso: string; endIso: string }) => {
    reads.windows.push(w)
    return { conversations: 2, cost_usd: '12.50', tokens: 10 }
  }),
}))
vi.mock('../../../server/usage/complete-spend', () => ({
  ONE_PROJECT_PAGE: { assigned: 'rollup' },
  completeOneProjectSpend: vi.fn(async (_tx: unknown, _id: string, w: { startIso: string; endIso: string }) => {
    reads.windows.push(w)
    return { costUsd: reads.usd, tokens: 900, assignedUsd: 0, assignedPeople: 0 }
  }),
  completeProjectPeople: vi.fn(async () => ({
    members: [{ displayName: 'Ana', email: 'ana@x.test', costUsd: 420, tokens: 900, activeDays: 5 }],
  })),
}))
const spendRow = (key: string, label: string, dims: Record<string, string | null>) => ({
  key, label, dims, usd: 420, tokens: 900, interactions: 0, measured: true, unpricedTokens: 0, unpricedRecords: 0, gaps: [], sources: [],
})
const floor = { archivedThrough: null, windowReachesBelow: false }
vi.mock('../../../server/usage/spend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../server/usage/spend')>()),
  spendByActivity: vi.fn(async () => ({ rows: [spendRow('feature-dev', 'feature-dev', { activity: 'feature-dev' })], floor })),
  spendModelMix: vi.fn(async () => ({ rows: [spendRow('m', 'Model M', { model: 'm' })], floor, totalUsd: 420 })),
}))
vi.mock('../../../server/projects/outlook-load', () => ({
  loadProjectOutlook: vi.fn(async (_tx: unknown, _p: unknown, _c: unknown, _d: unknown, range: { from: string; to: string } | null = null) => {
    reads.outlookRanges.push(range)
    const from = range?.from ?? '2026-01-05'
    const to = range?.to ?? '2026-06-30'
    return {
      frame: { kind: 'project', from, to, today: '2026-08-11', since_label: '', days_total: 1, days_gone: 1, last_spend_day: '2026-06-20' },
      sentence: 'outlook sentence',
      used_usd: reads.usd === 420 ? '420.00' : '0.00',
      budget_usd: '1000.00',
      used_pct: reads.usd === 420 ? 42 : null,
      parts: null,
      ...(reads.lowerBound ? { lower_bound: true } : {}),
    }
  }),
}))

const { loadCloseOut, loadStatement, requireCloseOutProject, requireStatementProject, closeOutCsv } = await import('../../../server/projects/close-out')
const { resolveStatementRange } = await import('../../../server/projects/statement-range')

const CLOCK = { now: '2026-08-11T12:00:00.000Z', today: '2026-08-11', settledThrough: '2026-08-10' }
const tx = { execute: vi.fn(async () => [{ n: '3' }]) } as never
const project = (over: Record<string, unknown> = {}) => ({
  id: '9a1e0000-0000-4000-8000-000000000001',
  code: 'ATLAS',
  display_name: 'Atlas',
  type: 'billable',
  wbs_code: null,
  end_date: null,
  ended: false,
  region_id: '9a1e0000-0000-4000-8000-0000000000b1',
  access: 'member',
  ...over,
})
const session = (over: Record<string, unknown> = {}) => ({ teammateId: '9a1e0000-0000-4000-8000-0000000000a1', role: 'developer', regionId: '9a1e0000-0000-4000-8000-0000000000b1', ...over }) as never

beforeEach(() => {
  reads.windows = []
  reads.outlookRanges = []
  reads.membership = null
  reads.admin = null
  reads.lowerBound = false
  reads.usd = 420
})

describe('statement range', () => {
  it('keeps a settled range as asked and leaves the filling day out when it is reached', () => {
    expect(resolveStatementRange({ from: '2026-08-01', to: '2026-08-05' }, CLOCK)).toMatchObject({ from: '2026-08-01', to: '2026-08-05', leftOutDay: null })
    expect(resolveStatementRange({ from: '2026-08-01', to: '2026-08-11' }, CLOCK)).toMatchObject({ to: '2026-08-10', requestedTo: '2026-08-11', leftOutDay: '2026-08-11' })
    expect(resolveStatementRange({ from: '2026-08-01', to: '2026-09-30' }, CLOCK)).toMatchObject({ to: '2026-08-10', leftOutDay: '2026-08-11' })
  })

  it('answers 400 for impossible days, a reversed range, a range with no settled day, and one that is too long', () => {
    const status = (q: unknown) => {
      try {
        resolveStatementRange(q, CLOCK)
        return 200
      } catch (e) {
        return (e as { statusCode: number }).statusCode
      }
    }
    expect(status({ from: '2026-02-31', to: '2026-03-05' })).toBe(400)
    expect(status({ from: '2026-03-01', to: '2026-09-31' })).toBe(400)
    expect(status({ from: '2026-03-01' })).toBe(400)
    expect(status({ from: '2026-03-02', to: '2026-03-01' })).toBe(400)
    expect(status({ from: '2026-08-11', to: '2026-08-11' })).toBe(400)
    expect(status({ from: '2015-01-01', to: '2026-08-10' })).toBe(400)
    expect(status({ from: '2026-08-10', to: '2026-08-10' })).toBe(200)
  })
})

describe('who may read a statement', () => {
  it('lets a member, and an admin of the region, read a running project, and nobody else', async () => {
    reads.membership = project()
    expect((await requireStatementProject(tx, session(), 'ATLAS')).code).toBe('ATLAS')
    reads.membership = null
    reads.admin = project({ access: 'admin' })
    expect((await requireStatementProject(tx, session({ role: 'admin' }), 'ATLAS')).access).toBe('admin')
    await expect(requireStatementProject(tx, session({ role: 'admin', regionId: '9a1e0000-0000-4000-8000-0000000000b2' }), 'ATLAS')).rejects.toMatchObject({ statusCode: 404 })
    await expect(requireStatementProject(tx, session(), 'ATLAS')).rejects.toMatchObject({ statusCode: 404 })
  })

  it('applies the close-out door first, so only the ended check differs', async () => {
    reads.membership = project()
    await expect(requireCloseOutProject(tx, session(), 'ATLAS')).rejects.toMatchObject({ statusCode: 409 })
    reads.membership = null
    await expect(requireCloseOutProject(tx, session(), 'ATLAS')).rejects.toMatchObject({ statusCode: 404 })
    reads.membership = project({ ended: true, end_date: '2026-06-30' })
    expect((await requireCloseOutProject(tx, session(), 'ATLAS')).ended).toBe(true)
  })
})

describe('a statement whose total leaves out unpriced usage', () => {
  const range = resolveStatementRange({ from: '2026-08-01', to: '2026-08-05' }, CLOCK)
  it('reads "at least" for the amount and the share, and carries the flag', async () => {
    reads.lowerBound = true
    const s = await loadStatement(tx, project() as never, CLOCK, range)
    expect(s.spend.lower_bound).toBe(true)
    expect(s.spend.sentence).toContain('spent at least $420 ')
    expect(s.spend.sentence).toContain('at least 42% of the $1,000 AI budget')
    reads.lowerBound = false
    const firm = await loadStatement(tx, project() as never, CLOCK, range)
    expect(firm.spend).not.toHaveProperty('lower_bound')
    expect(firm.spend.sentence).not.toContain('at least')
  })

  it('with under one known cent says the spend is not known, keeps the budget, and leaves the CSV cells empty', async () => {
    reads.lowerBound = true
    reads.usd = 0.009
    const s = await loadStatement(tx, project() as never, CLOCK, range)
    expect(s.spend).toMatchObject({ lower_bound: true, people_usd: '0.00', budget_usd: '1000.00', used_pct: null })
    expect(s.spend.sentence).toContain('is not known yet: it has usage with no price. Its AI budget for that time is $1,000.')
    expect(s.spend.sentence).not.toMatch(/at least|No AI budget/)
    const csv = closeOutCsv(s)
    expect(csv).toMatch(/^summary,Total spend,,,/m)
    expect(csv).toMatch(/^summary,People spend,,,/m)
    expect(csv).toContain('Total spend is not known yet: some usage has no price yet')
  })
})

describe('a statement for the close-out range is the close-out', () => {
  const figures = (r: Awaited<ReturnType<typeof loadCloseOut>>) => ({
    ...r,
    spend: { ...r.spend, sentence: '' },
    window: { from: r.window.from, to: r.window.to, days: r.window.days, last_spend_day: r.window.last_spend_day },
  })

  it('returns the same figures, rows and csv lines for one range, and reads the same window', async () => {
    const ended = project({ ended: true, end_date: '2026-06-30' }) as never
    const closeOut = await loadCloseOut(tx, ended, CLOCK)
    const closeWindows = reads.windows
    reads.windows = []
    const range = resolveStatementRange({ from: closeOut.window.from, to: closeOut.window.to }, CLOCK)
    const statement = await loadStatement(tx, ended, CLOCK, range)
    expect(reads.outlookRanges).toEqual([null, { from: '2026-01-05', to: '2026-06-30' }])
    expect(reads.windows).toEqual(closeWindows)
    expect(figures(statement)).toEqual(figures(closeOut))
    expect(closeOutCsv(statement)).toBe(closeOutCsv(closeOut))
  })

  it('works on a running project and says the filling day is left out', async () => {
    const range = resolveStatementRange({ from: '2026-07-01', to: '2026-08-11' }, CLOCK)
    const s = await loadStatement(tx, project() as never, CLOCK, range)
    expect(s.project.end_date).toBeNull()
    expect(s.window).toMatchObject({ from: '2026-07-01', to: '2026-08-10', settled_through: '2026-08-10', left_out_day: '2026-08-11' })
    expect(s.spend.sentence).toContain('from Jul 1, 2026 to Aug 10, 2026')
    expect(s.spend.sentence).toContain('42% of the $1,000 AI budget for the months these dates touch.')
    expect(s.spend.sentence).not.toContain('for those dates')
    expect(closeOutCsv(s)).toContain('2026-08-11 is still filling and is left out')
    expect(reads.windows.every((w) => w.endIso === '2026-08-11T00:00:00.000Z')).toBe(true)
  })
})
