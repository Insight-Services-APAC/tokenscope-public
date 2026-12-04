import { describe, it, expect } from 'vitest'
import {
  MIN_SPLIT_PEOPLE,
  buildBillableShare,
  signedUsd2,
  splitBarSegments,
  splitChange,
  type ChangeSplitInput,
} from '../../../shared/ai-budget/unit-opening'
import { billableMonths, pickMovers, splitOf } from '../../../server/ai-budget/unit-opening'

const base: ChangeSplitInput = { peopleThen: 5, peopleNow: 6, tokensThen: 5000, tokensNow: 12000, usdThen: 50, usdNow: 180 }
const cents = (n: number): number => Math.round(n * 100)
const sumCents = (s: NonNullable<ReturnType<typeof splitChange>>): number => s.parts.reduce((a, p) => a + cents(p.usd), 0)

describe('splitChange: people, use per person, price per token', () => {
  it('splits a known case exactly: 10 from people, 60 from use, 60 from price per token', () => {
    const s = splitChange(base)!
    expect(s.parts.map((p) => [p.key, p.usd])).toEqual([['people', 10], ['use', 60], ['mix', 60]])
    expect(s.totalUsd).toBe(130)
    expect(s.sentence).toBe('The change of +$130.00 splits into +$10.00 from people, +$60.00 from use per person and +$60.00 from price per token.')
  })

  it('adds up to the change to the cent for awkward numbers, rising and falling', () => {
    let n = 0
    for (let seed = 1; seed <= 400; seed++) {
      const r = (k: number): number => ((seed * 9301 + k * 49297) % 233280) / 233280
      const i: ChangeSplitInput = {
        peopleThen: 5 + Math.floor(r(1) * 40),
        peopleNow: 5 + Math.floor(r(2) * 40),
        tokensThen: 1000 + Math.floor(r(3) * 9_000_000),
        tokensNow: 1000 + Math.floor(r(4) * 9_000_000),
        usdThen: Math.round(r(5) * 1_000_000) / 100 + 0.01,
        usdNow: Math.round(r(6) * 1_000_000) / 100 + 0.01,
      }
      const s = splitChange(i)!
      expect(sumCents(s)).toBe(cents(i.usdNow) - cents(i.usdThen))
      expect(cents(s.totalUsd)).toBe(cents(i.usdNow) - cents(i.usdThen))
      n++
    }
    expect(n).toBe(400)
  })

  it('shares the cents by largest remainder: three equal thirds of a cent still add up', () => {
    const s = splitChange({ peopleThen: 5, peopleNow: 5, tokensThen: 3, tokensNow: 3, usdThen: 0.01, usdNow: 0.02 })!
    expect(sumCents(s)).toBe(1)
  })

  it('a fall is negative on its parts: fewer people and cheaper models', () => {
    const s = splitChange({ peopleThen: 10, peopleNow: 8, tokensThen: 10000, tokensNow: 8000, usdThen: 100, usdNow: 60 })!
    expect(s.parts[0]!.usd).toBeLessThan(0)
    expect(s.parts[2]!.usd).toBeLessThan(0)
    expect(s.totalUsd).toBe(-40)
    expect(sumCents(s)).toBe(-4000)
  })

  it('no change at all gives three zero parts', () => {
    const s = splitChange({ ...base, peopleNow: 5, tokensNow: 5000, usdNow: 50 })!
    expect(s.parts.map((p) => p.usd)).toEqual([0, 0, 0])
    expect(splitBarSegments(s.parts).segments).toEqual([])
  })

  it('is gated: fewer than 5 people in either month, or no tokens, says nothing', () => {
    expect(MIN_SPLIT_PEOPLE).toBe(5)
    expect(splitChange({ ...base, peopleThen: 4 })).toBeNull()
    expect(splitChange({ ...base, peopleNow: 4 })).toBeNull()
    expect(splitChange({ ...base, peopleThen: 5, peopleNow: 5 })).not.toBeNull()
    expect(splitChange({ ...base, tokensThen: 0 })).toBeNull()
    expect(splitChange({ ...base, tokensNow: 0 })).toBeNull()
  })

  it('says what each part is in words, with the price per million tokens', () => {
    const s = splitChange(base)!
    expect(s.parts[0]!.detail).toBe('6 people used AI, was 5')
    expect(s.parts[1]!.detail).toBe('100% more use per person')
    expect(s.parts[2]!.label).toBe('Price per token')
    expect(s.parts[2]!.detail).toBe('$15,000.00 per million tokens, was $10,000.00. Moves with the models used and how much context is reused')
  })
})

describe('the bar', () => {
  it('puts savings left and costs right on one scale of the larger side', () => {
    const parts = [
      { key: 'people' as const, label: 'People', usd: 30, detail: '' },
      { key: 'use' as const, label: 'Use per person', usd: -10, detail: '' },
      { key: 'mix' as const, label: 'Price per token', usd: 10, detail: '' },
    ]
    const b = splitBarSegments(parts)
    expect(b.segments.map((s) => [s.key, s.side, Math.round(s.widthPct)])).toEqual([['people', 'up', 75], ['use', 'down', 25], ['mix', 'up', 25]])
    expect(b.upUsd).toBe(40)
    expect(b.downUsd).toBe(10)
  })
  it('signs dollars with a real minus', () => {
    expect(signedUsd2(-1234.5)).toBe('−$1,234.50')
    expect(signedUsd2(0)).toBe('+$0.00')
  })
})

describe('splitOf reads the one split row and ignores it as a mover', () => {
  const row = (o: Record<string, unknown>) => ({ dim: 'project', k: 'p', code: null, name: null, managers: null, now_usd: '1', then_usd: '1', tot_now: '1', tot_then: '1', abs_total: '1', tokens_now: null, tokens_then: null, people_now: null, people_then: null, ...o }) as never
  it('builds a split from the totals row', () => {
    const s = splitOf([row({ dim: 'split', k: null, now_usd: '180', then_usd: '50', tokens_now: '12000', tokens_then: '5000', people_now: '6', people_then: '5' })])
    expect(s?.totalUsd).toBe(130)
  })
  it('is null without the row, and under the gate', () => {
    expect(splitOf([row({})])).toBeNull()
    expect(splitOf([row({ dim: 'split', tokens_now: '1', tokens_then: '1', people_now: '4', people_then: '9' })])).toBeNull()
  })
  it('is null while the rollup still rebuilds the cache-read tokens', () => {
    expect(splitOf([row({ dim: 'split', k: null, now_usd: '180', then_usd: '50', tokens_now: '12000', tokens_then: '5000', people_now: '6', people_then: '5', cache_pending: 'true' })])).toBeNull()
  })
  it('names a Claude model the way the rest of the product does, never by its raw id', () => {
    const picked = pickMovers([
      row({ dim: 'model', k: 'claude-sonnet-4-5', now_usd: '120', then_usd: '28', tot_now: '200', tot_then: '100', abs_total: '184' }),
      row({ dim: 'model', k: 'unknown', now_usd: '8', then_usd: '72', tot_now: '200', tot_then: '100', abs_total: '184' }),
      row({ dim: 'model', k: 'totally-new-model-x', now_usd: '72', then_usd: '0', tot_now: '200', tot_then: '100', abs_total: '184' }),
    ])
    expect(picked.movers.map((m) => m.line)).toEqual([
      '+$92 on Claude Sonnet 4.5: 60% of Claude spend, was 28%.',
      '+$72 on an unnamed Claude model: 36% of Claude spend, was 0%.',
      '−$64 on an unnamed Claude model: 4% of Claude spend, was 72%.',
    ])
  })
  it('the split row is never chosen as a mover', () => {
    const picked = pickMovers([row({ dim: 'split', k: null, now_usd: '900', then_usd: '0' }), row({ dim: 'project', k: 'p', now_usd: '5', then_usd: '1' })])
    expect(picked.movers).toHaveLength(1)
    expect(picked.movers[0]!.kind).toBe('project')
  })
})

describe('buildBillableShare', () => {
  const months = ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12']
  const rows = [
    { month: '2026-10', billableUsd: 20, totalUsd: 50, unpriced: false },
    { month: '2026-12', billableUsd: 90, totalUsd: 180, unpriced: false },
  ]
  it('is of all the unit spend, with this month partial and the earlier months whole', () => {
    const b = buildBillableShare({ rows, month: '2026-12', settledThrough: '2026-12-02', months })
    expect(b.months).toHaveLength(6)
    expect(b.months.at(-1)).toMatchObject({ share: 0.5, partial: true })
    expect(b.months.filter((m) => m.partial)).toHaveLength(1)
    expect(b.months[3]).toMatchObject({ share: 0.4, partial: false })
    expect(b.months[0]!.share).toBeNull()
    expect(b.sentence).toBe("50% of this unit's spend so far this month to 2 Dec is on billable projects: $90 of $180.")
    expect(b.basis).toContain('no project')
  })
  it('a month with spend and no billable project is 0%, not missing', () => {
    const b = buildBillableShare({ rows: [{ month: '2026-12', billableUsd: 0, totalUsd: 10, unpriced: false }], month: '2026-12', settledThrough: '2026-12-02', months })
    expect(b.months.at(-1)!.share).toBe(0)
    expect(b.sentence).toContain('0%')
  })
  it('says there is nothing yet on the first day of the month', () => {
    const b = buildBillableShare({ rows: [], month: '2026-12', settledThrough: '2026-11-30', months })
    expect(b.sentence).toContain('No settled spend yet')
    expect(b.months.at(-1)!.share).toBeNull()
  })
  it('does not state a share when Microsoft credits have no price', () => {
    const b = buildBillableShare({ rows: [{ month: '2026-12', billableUsd: 5, totalUsd: 10, unpriced: true }], month: '2026-12', settledThrough: '2026-12-02', months })
    expect(b.months.at(-1)).toMatchObject({ share: null, incomplete: true })
    expect(b.sentence).toContain('cannot be stated')
  })
  it('a month whose only usage is unpriced Microsoft credit says the share cannot be stated, not that there is no spend', () => {
    const b = buildBillableShare({ rows: [{ month: '2026-12', billableUsd: 0, totalUsd: 0, unpriced: true }], month: '2026-12', settledThrough: '2026-12-02', months })
    expect(b.sentence).toContain('cannot be stated')
    expect(b.sentence).not.toContain('No settled spend')
  })
  it('names six UTC months ending with the server month, across a year end', () => {
    expect(billableMonths({ now: '2027-02-03T10:00:00.000Z', today: '2027-02-03', settledThrough: '2027-02-02' })).toEqual(['2026-09', '2026-10', '2026-11', '2026-12', '2027-01', '2027-02'])
  })
})
