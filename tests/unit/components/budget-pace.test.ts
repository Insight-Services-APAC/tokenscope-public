// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  budgetPace,
  budgetPaceKind,
  budgetPaceLabel,
  projectedMonthEnd,
} from '../../../app/composables/useRagState'

const DAYS = 31

describe('budgetPace — the two cases raw percent could not tell apart', () => {
  it('90% of the budget on day 5 is On pace to exceed — this pace finishes at ~5.6x', () => {
    expect(budgetPace(450, 500, 5, DAYS)).toBe('pace-over')
  })

  it('90% of the budget on day 28 is NOT on pace to exceed — this pace finishes at ~1.0x', () => {
    expect(budgetPace(450, 500, 28, DAYS)).toBe('warning')
    expect(budgetPace(450, 500, 5, DAYS)).not.toBe(budgetPace(450, 500, 28, DAYS))
  })
})

describe('budgetPace — the bands', () => {
  it('already past the allocation is Over regardless of the day', () => {
    expect(budgetPace(600, 500, 1, DAYS)).toBe('over')
    expect(budgetPace(650, 500, 31, DAYS)).toBe('over')
  })

  it('on this pace finishing past the allocation is On pace to exceed — a forecast, not the fact', () => {
    expect(budgetPace(250, 500, 10, 30)).toBe('pace-over')
  })

  it('on this pace finishing at 85-100% is Warning', () => {
    const elapsed = 15 / 30
    expect(budgetPace(500 * 0.85 * elapsed, 500, 15, 30)).toBe('warning')
    expect(budgetPace(500 * 0.99 * elapsed, 500, 15, 30)).toBe('warning')
  })

  it('on this pace finishing under 85% is Healthy', () => {
    const elapsed = 15 / 30
    expect(budgetPace(500 * 0.84 * elapsed, 500, 15, 30)).toBe('healthy')
    expect(budgetPace(10, 500, 15, 30)).toBe('healthy')
  })

  it('an allocation with nothing spent against it is Not started, never Healthy', () => {
    expect(budgetPace(0, 500, 14, DAYS)).toBe('not-started')
    expect(budgetPace(0, 500, 14, DAYS)).not.toBe('healthy')
  })

  it('no allocation is No budget set — there is nothing to be healthy against', () => {
    expect(budgetPace(120, 0, 14, DAYS)).toBe('no-budget')
    expect(budgetPace(0, 0, 14, DAYS)).toBe('no-budget')
  })
})

describe('budgetPace — the calendar', () => {
  it('on the last day the projection degenerates to the actual', () => {
    expect(budgetPace(420, 500, 31, 31)).toBe('healthy')
    expect(budgetPace(440, 500, 31, 31)).toBe('warning')
  })

  it('a degenerate calendar extrapolates nothing rather than dividing by zero', () => {
    expect(budgetPace(120, 500, 0, 0)).toBe('too-early')
    expect(budgetPace(490, 500, 0, 0)).toBe('too-early')
    expect(budgetPace(120, 500, 3, 0)).toBe('healthy')
    expect(budgetPace(490, 500, 3, 0)).toBe('warning')
  })
})

describe('budgetPace — the pill keeps the words and the colours (bar the D8 split)', () => {
  it('maps each state to its word — only the forecast got a new one', () => {
    expect(budgetPaceLabel('healthy')).toBe('Healthy')
    expect(budgetPaceLabel('warning')).toBe('Warning')
    expect(budgetPaceLabel('over')).toBe('Over')
    expect(budgetPaceLabel('pace-over')).toBe('On pace to exceed')
    expect(budgetPaceLabel('pace-over')).not.toBe('Over')
    expect(budgetPaceLabel('not-started')).toBe('Not started')
    expect(budgetPaceLabel('no-budget')).toBe('No budget set')
  })

  it('maps each state to its RAG colour — the forecast is amber, the fact red', () => {
    expect(budgetPaceKind('healthy')).toBe('rag-green')
    expect(budgetPaceKind('warning')).toBe('rag-amber')
    expect(budgetPaceKind('over')).toBe('rag-red')
    expect(budgetPaceKind('pace-over')).toBe('rag-amber')
    expect(budgetPaceKind('not-started')).toBe('neutral')
  })

  it('withholds a projection before day 3, but never withholds a FACT', () => {
    expect(budgetPace(400, 1000, 1, 31)).toBe('too-early')
    expect(budgetPace(400, 1000, 0, 31)).toBe('too-early')
    expect(budgetPace(400, 1000, -1, 31)).toBe('too-early')
    expect(budgetPace(1200, 1000, 0, 31)).toBe('over')
    expect(budgetPace(1200, 1000, -1, 31)).toBe('over')
    expect(budgetPace(1200, 1000, 1, 31)).toBe('over')
    expect(budgetPace(400, 1000, 3, 31)).toBe('pace-over')
  })

  it('exactly 100% of the allocation is not "Over"', () => {
    expect(budgetPace(500, 500, 31, 31)).not.toBe('over')
    expect(budgetPace(500, 500, 31, 31)).not.toBe('pace-over')
  })
})

describe('projectedMonthEnd — the figure behind the pace-over line', () => {
  it('withholds a projection below the day floor, like the pace it justifies', () => {
    expect(projectedMonthEnd(400, 2, 31)).toBeNull()
    expect(projectedMonthEnd(400, 0, 31)).toBeNull()
    expect(projectedMonthEnd(400, -1, 31)).toBeNull()
  })

  it('declines a degenerate calendar rather than extrapolating from it', () => {
    expect(projectedMonthEnd(120, 3, 0)).toBeNull()
  })

  it('degenerates to the actual on the last day', () => {
    expect(projectedMonthEnd(420, 31, 31)).toBe(420)
    expect(projectedMonthEnd(420, 40, 31)).toBe(420)
  })

  it("is per-bucket: two spends, two projections, neither their sum's (r1-M4, design test 23)", () => {
    const a = projectedMonthEnd(379.83, 3, 31)
    const b = projectedMonthEnd(200, 3, 31)
    const portfolio = projectedMonthEnd(379.83 + 200, 3, 31)
    expect(a).toBeCloseTo(3924.91, 2)
    expect(b).toBeCloseTo(2066.67, 2)
    expect(a).not.toBe(b)
    expect(a).not.toBe(portfolio)
    expect(b).not.toBe(portfolio)
  })

  it("agrees with budgetPace's verdict — the figure and the pill cannot disagree", () => {
    const proj = projectedMonthEnd(400, 3, 31)
    expect(proj).toBeCloseTo(4133.33, 2)
    expect(proj as number).toBeGreaterThan(1000)
    expect(budgetPace(400, 1000, 3, 31)).toBe('pace-over')
  })
})
