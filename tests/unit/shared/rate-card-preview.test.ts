import { describe, it, expect } from 'vitest'
import {
  buildPreview,
  cardInForce,
  leadParts,
  monthBounds,
  monthName,
  previewChange,
  previewMonth,
  priceTokens,
  type PreviewCard,
  type PreviewRateLine,
  type PreviewUsageRow,
} from '../../../shared/admin/rate-card-preview'

const R1 = '9a1e0000-0000-4000-8000-000000000001'
const R2 = '9a1e0000-0000-4000-8000-000000000002'
const line = (unit: string, cost: number, model: string | null = null): PreviewRateLine => ({ unit, unitQty: 1_000_000, unitCostUsd: cost, model })
const card = (over: Partial<PreviewCard>): PreviewCard => ({
  regionId: null, version: 1, fromTs: '2026-01-01T00:00:00Z', toTs: null, lines: [line('input', 3)], ...over,
})
const use = (over: Partial<PreviewUsageRow>): PreviewUsageRow => ({
  day: '2026-11-10', regionId: R1, model: 'm1', tokenType: 'input', tokens: 1_000_000, ...over,
})

describe('month and prices', () => {
  it('previews the month before the month of the first unsettled day', () => {
    expect(previewMonth('2026-12-07')).toBe('2026-11')
    expect(previewMonth('2026-11-30')).toBe('2026-11')
    expect(previewMonth('2026-11-29')).toBe('2026-10')
    expect(previewMonth('2027-01-14')).toBe('2026-12')
    expect(monthBounds('2026-11')).toEqual({ start: '2026-11-01', nextStart: '2026-12-01' })
    expect(monthBounds('2026-12')).toEqual({ start: '2026-12-01', nextStart: '2027-01-01' })
    expect(monthName('2026-11')).toBe('November')
  })

  it('an exact model line wins over the any-model line; no line means no price', () => {
    const lines = [line('input', 3), line('input', 9, 'm1')]
    expect(priceTokens(lines, 'input', 'm1', 1_000_000)).toBe(9)
    expect(priceTokens(lines, 'input', 'm2', 2_000_000)).toBe(6)
    expect(priceTokens(lines, 'output', 'm1', 5)).toBeNull()
  })

  it('picks the card by day, region card before global, newest version first', () => {
    const g1 = card({ version: 1, toTs: '2026-11-16T00:00:00Z' })
    const g2 = card({ version: 2, fromTs: '2026-11-16T00:00:00Z' })
    const r = card({ regionId: R1, version: 1, lines: [line('input', 1)] })
    expect(cardInForce([g1, g2], '2026-11-15', R1)).toBe(g1)
    expect(cardInForce([g1, g2], '2026-11-16', R1)).toBe(g2)
    expect(cardInForce([g1, g2, r], '2026-11-16', R1)).toBe(r)
    expect(cardInForce([g1, g2, r], '2026-11-16', R2)).toBe(g2)
    expect(cardInForce([g1], '2026-12-01', R1)).toBeNull()
  })
})

describe('buildPreview', () => {
  const draftLines = [line('input', 5), line('output', 10)]

  it('costs each day under the card then in force and the whole month under the draft', () => {
    const cards = [card({ version: 1, toTs: '2026-11-16T00:00:00Z' }), card({ version: 2, fromTs: '2026-11-16T00:00:00Z', lines: [line('input', 4)] })]
    const r = buildPreview({
      month: '2026-11',
      usage: [use({ day: '2026-11-10' }), use({ day: '2026-11-20' })],
      cards,
      draft: { regionId: null, lines: draftLines },
    })
    expect(r.nowUsd).toBe(7)
    expect(r.newUsd).toBe(10)
    expect(r.changeUsd).toBe(3)
    expect(r.hasUsage).toBe(true)
    expect(r.lines).toHaveLength(1)
    expect(r.other).toBeNull()
  })

  it('ranks the lines that move most, keeps three and folds the rest into everything else', () => {
    const cards = [card({ lines: [line('input', 3), line('output', 15), line('cache-read', 1), line('cache-write', 4)] })]
    const draft = [line('input', 3), line('output', 10), line('cache-read', 0.5), line('cache-write', 4)]
    const usage = [
      use({ tokenType: 'output', tokens: 2_000_000 }),
      use({ tokenType: 'cache-read', tokens: 4_000_000 }),
      use({ tokenType: 'input', tokens: 1_000_000 }),
      use({ tokenType: 'cache-write', tokens: 1_000_000 }),
      use({ model: 'm2', tokenType: 'input', tokens: 1_000_000 }),
    ]
    const r = buildPreview({ month: '2026-11', usage, cards, draft: { regionId: null, lines: draft } })
    expect(r.lines.map((l) => l.label)).toEqual(['m1, output tokens', 'm1, cache reads'])
    expect(r.lines[0]!.changeUsd).toBe(-10)
    expect(r.lines[1]!.changeUsd).toBe(-2)
    expect(r.other).toMatchObject({ count: 3, changeUsd: 0 })
    expect(r.nowUsd).toBe(30 + 4 + 3 + 4 + 3)
    expect(r.newUsd).toBe(20 + 2 + 3 + 4 + 3)
    expect(r.changePct).toBeCloseTo(((r.newUsd - r.nowUsd) / r.nowUsd) * 100)
  })

  it('a global draft leaves a region that has its own card unchanged; a region draft touches only its region', () => {
    const cards = [card({ lines: [line('input', 3)] }), card({ regionId: R2, lines: [line('input', 1)] })]
    const usage = [use({ regionId: R1 }), use({ regionId: R2 })]
    const g = buildPreview({ month: '2026-11', usage, cards, draft: { regionId: null, lines: draftLines } })
    expect(g.nowUsd).toBe(4)
    expect(g.newUsd).toBe(6)
    const reg = buildPreview({ month: '2026-11', usage, cards, draft: { regionId: R1, lines: draftLines } })
    expect(reg.newUsd).toBe(6)
  })

  it('flags usage a card cannot price, and reports no usage', () => {
    const r = buildPreview({ month: '2026-11', usage: [use({ tokenType: 'output' })], cards: [card({})], draft: { regionId: null, lines: draftLines } })
    expect(r.unpricedNow).toBe(true)
    expect(r.unpricedNew).toBe(false)
    expect(r.changePct).toBeNull()
    const none = buildPreview({ month: '2026-11', usage: [], cards: [], draft: { regionId: null, lines: draftLines } })
    expect(none.hasUsage).toBe(false)
  })
})

describe('words', () => {
  it('names the direction, and says the same when equal', () => {
    expect(leadParts({ nowUsd: 41200, newUsd: 38950, changeUsd: -2250, changePct: -5.46 })).toEqual({ newText: '$38,950', nowText: '$41,200', changeText: '5.5% less' })
    expect(leadParts({ nowUsd: 100, newUsd: 120, changeUsd: 20, changePct: 20 }).changeText).toBe('20.0% more')
    expect(leadParts({ nowUsd: 100, newUsd: 100, changeUsd: 0, changePct: 0 }).changeText).toBe('the same')
    expect(leadParts({ nowUsd: 0, newUsd: 50, changeUsd: 50, changePct: null }).changeText).toBe('$50.00 more')
  })

  it('shows signed changes and no change for zero', () => {
    expect(previewChange(-1900)).toBe('-$1,900')
    expect(previewChange(2.5)).toBe('+$2.50')
    expect(previewChange(0)).toBe('no change')
  })
})
