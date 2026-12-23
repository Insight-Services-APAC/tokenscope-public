import { describe, it, expect } from 'vitest'
import { allocateHierarchy, gapNote, notChargeableNote, partCents, partCentsNear, sumCents, toCents, toDriverRows, toModelRows, toSeriesRows } from '../../../server/usage/spend/cents'
import type { SpendRow } from '../../../server/usage/spend/types'

const row = (key: string, usd: number, extra: Partial<SpendRow> = {}): SpendRow => ({
  key, label: key, dims: {}, usd, tokens: 0, interactions: 0, measured: true, unpricedTokens: 0, unpricedRecords: 0, gaps: [], sources: [], ...extra,
})

describe('toCents', () => {
  it('a displayed list adds to its displayed total', () => {
    const out = toCents([row('a', 0.333), row('b', 0.333), row('c', 0.334)], (r) => r.key, 1)
    expect(out.reduce((a, r) => a + r.cents, 0)).toBe(100)
  })
  it('ties break by key, whatever the input order', () => {
    const rows = [row('b', 1 / 3), row('a', 1 / 3), row('c', 1 / 3)]
    const fwd = Object.fromEntries(toCents(rows, (r) => r.key, 1).map((r) => [r.key, r.cents]))
    const rev = Object.fromEntries(toCents([...rows].reverse(), (r) => r.key, 1).map((r) => [r.key, r.cents]))
    expect(fwd).toEqual(rev)
    expect(fwd.a).toBe(34)
  })
})

describe('partCents', () => {
  const parts = [row('a', 10.006), row('b', 10.006), row('c', 5.004)]
  const add = (xs: Array<{ cents: number }>) => xs.reduce((a, x) => a + x.cents, 0)
  it('a firm total: the parts add to it', () => {
    expect(add(partCents(parts, (r) => r.key, 25.016, false))).toBe(2502)
  })
  it('a floor: every part is rounded down on its own, so together they never pass it', () => {
    expect(partCents(parts, (r) => r.key, 25.016, true).map((r) => r.cents)).toEqual([1000, 1000, 500])
  })
  it('a part list read apart takes the total only within its rounding, and keeps its own sum when it really differs', () => {
    expect(add(partCentsNear(parts, (r) => r.key, 2501, false))).toBe(2501)
    expect(add(partCentsNear(parts, (r) => r.key, 2700, false))).toBe(2502)
  })
})

describe('sumCents', () => {
  it('rounds exactly half a cent up, whatever the parts and their order', () => {
    expect(sumCents([0.1, 0.045])).toBe(15)
    expect(sumCents([0.045, 0.1])).toBe(15)
    expect(sumCents([0.145])).toBe(15)
    expect(sumCents([1.004999, 0.000001])).toBe(101)
    expect(sumCents([0.1, 0.044999])).toBe(14)
    expect(sumCents([])).toBe(0)
  })
})

describe('allocateHierarchy', () => {
  const cells = [
    { teammateId: 'p', day: '2026-06-10', surface: 'interactive', model: 'm1', usd: 0.333 },
    { teammateId: 'p', day: '2026-06-10', surface: 'interactive', model: 'm2', usd: 0.333 },
    { teammateId: 'p', day: '2026-06-10', surface: 'code-review', model: 'm1', usd: 0.334 },
  ]
  it('cuts the person-day ledger amount into surfaces, then models, exactly', () => {
    const cut = allocateHierarchy(cells, new Map([['p|2026-06-10', 1]]))
    expect(cut.reduce((a, c) => a + c.cents, 0)).toBe(100)
    const surface = (s: string) => cut.filter((c) => c.surface === s).reduce((a, c) => a + c.cents, 0)
    expect(surface('interactive') + surface('code-review')).toBe(100)
  })
  it('the same cells in another order cut the same way', () => {
    const a = allocateHierarchy(cells, new Map([['p|2026-06-10', 1]])).map((c) => c.cents)
    const b = allocateHierarchy([...cells].reverse(), new Map([['p|2026-06-10', 1]])).map((c) => c.cents).reverse()
    expect(b).toEqual(a)
  })
  it('the person-day\'s ledger amount is the authoritative total, not the cells\' sum', () => {
    const cut = allocateHierarchy(cells, new Map([['p|2026-06-10', 1.01]]))
    expect(cut.reduce((a, c) => a + c.cents, 0)).toBe(101)
  })
  it('without a ledger amount the total is the cells\' sum', () => {
    expect(allocateHierarchy(cells).reduce((a, c) => a + c.cents, 0)).toBe(100)
  })
})

describe('toDriverRows copy comes from the row\'s own gap', () => {
  const dayGrain = row('__provider_usage:provider-day-grain', 10, { measured: false, gaps: [{ reason: 'provider-day-grain', usd: 10 }], sources: ['copilot-interactive'] })
  const awaiting = row('__x:awaiting-provider-detail', 5, { measured: false, gaps: [{ reason: 'awaiting-provider-detail', usd: 5 }], sources: ['copilot-interactive'] })
  it('a day-grain remainder wears the source\'s copy; another reason does not', () => {
    expect(gapNote(dayGrain)).toMatch(/only the day's total/)
    expect(gapNote(awaiting)).toMatch(/No per-model provider facts/)
    expect(gapNote(row('claude-fable-5', 1))).toBeNull()
  })
  it('shares add to one over the rows', () => {
    const out = toDriverRows([row('a', 3), dayGrain, awaiting])
    expect(out.reduce((a, r) => a + r.sharePct, 0)).toBeCloseTo(1, 9)
    expect(out[1]!.gap_reason).toBe('provider-day-grain')
    expect(out[0]!.gap_reason).toBeNull()
  })
  it('not chargeable copy follows the mode', () => {
    expect(notChargeableNote(['copilot-code-review'], 'pool-utilisation')).toMatch(/No chargeable Copilot/)
    expect(notChargeableNote(['copilot-code-review'], 'chargeback')).toBeNull()
    expect(notChargeableNote(['claude-code'], null)).toBeNull()
  })
})

describe('toModelRows and toSeriesRows add to their displayed total', () => {
  const cents = (xs: ReadonlyArray<{ cost_usd: string }>) => xs.reduce((a, r) => a + Math.round(Number(r.cost_usd) * 100), 0)
  it('two $0.006 models show $0.01 and $0.00, never $0.02 against a $0.01 total', () => {
    const rows = toModelRows([row('a', 0.006), row('b', 0.006)])
    expect(cents(rows)).toBe(1)
  })
  it('a longer list adds to the cent of its rounded sum', () => {
    const usd = [0.333, 0.333, 0.334, 0.004, 0.004, 0.004]
    const rows = toModelRows(usd.map((u, i) => row(`m${i}`, u)))
    expect(cents(rows)).toBe(Math.round(usd.reduce((a, b) => a + b, 0) * 100))
  })
  it('a series day adds to its own total, each day on its own', () => {
    const r = (day: string, label: string, usd: number) => row(`${day}|${label}`, usd, { label, dims: { day } })
    const out = toSeriesRows([r('2026-06-01', 'a', 0.006), r('2026-06-01', 'b', 0.006), r('2026-06-02', 'a', 0.004)])
    expect(cents(out.filter((o) => o.day === '2026-06-01'))).toBe(1)
    expect(cents(out.filter((o) => o.day === '2026-06-02'))).toBe(0)
  })
})
