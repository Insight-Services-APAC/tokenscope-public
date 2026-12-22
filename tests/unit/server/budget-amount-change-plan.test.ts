// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { amountChangePlan, type AmountChangeFacts } from '../../../server/allocations/amount-change'
import { utcMonthStartInstant } from '../../../shared/reports/clock'
import { monthYearWords } from '../../../shared/format/month-words'

const KEYS = ['poolRow', 'amountChanged', 'coversClosedMonth', 'newStartsAfterMonth', 'newEndsAfterMonthStart'] as const

describe('a budget amount change takes effect from this month: every combination', () => {
  const all: AmountChangeFacts[] = []
  for (let n = 0; n < 32; n++) {
    all.push({
      poolRow: Boolean(n & 1),
      amountChanged: Boolean(n & 2),
      coversClosedMonth: Boolean(n & 4),
      newStartsAfterMonth: Boolean(n & 8),
      newEndsAfterMonthStart: Boolean(n & 16),
    })
  }

  it.each(all.map((f) => [KEYS.filter((k) => f[k]).join('+') || 'none', f] as const))('%s', (_l, f) => {
    const touchesClosedMonths = f.poolRow && f.amountChanged && f.coversClosedMonth
    const expected = !touchesClosedMonths ? 'in-place' : f.newStartsAfterMonth ? 'later' : f.newEndsAfterMonthStart ? 'split' : 'closed'
    expect(amountChangePlan(f)).toBe(expected)
  })

  it('the cases the issues name', () => {
    const running = { poolRow: true, coversClosedMonth: true, newStartsAfterMonth: false, newEndsAfterMonthStart: true }
    expect(amountChangePlan({ ...running, amountChanged: true })).toBe('split')
    expect(amountChangePlan({ ...running, amountChanged: false })).toBe('in-place')
    expect(amountChangePlan({ ...running, amountChanged: true, coversClosedMonth: false })).toBe('in-place')
    expect(amountChangePlan({ ...running, amountChanged: true, newEndsAfterMonthStart: false })).toBe('closed')
    expect(amountChangePlan({ ...running, amountChanged: true, newStartsAfterMonth: true })).toBe('later')
    expect(amountChangePlan({ ...running, amountChanged: true, poolRow: false })).toBe('in-place')
  })
})

describe('utcMonthStartInstant', () => {
  it('is the first instant of the UTC month holding the day, any day of it', () => {
    expect(utcMonthStartInstant('2026-12-01')).toBe('2026-12-01T00:00:00.000Z')
    expect(utcMonthStartInstant('2026-12-10')).toBe('2026-12-01T00:00:00.000Z')
    expect(utcMonthStartInstant('2026-12-31')).toBe('2026-12-01T00:00:00.000Z')
    expect(utcMonthStartInstant('2028-02-29')).toBe('2028-02-01T00:00:00.000Z')
  })

  it('throws on anything that is not a UTC day, rather than cut at a wrong month', () => {
    expect(() => utcMonthStartInstant('')).toThrow()
    expect(() => utcMonthStartInstant('2026-13-01')).toThrow()
    expect(() => utcMonthStartInstant('December')).toThrow()
  })
})

describe('monthYearWords', () => {
  it('names a month, a day or an instant in the shared month words', () => {
    expect(monthYearWords('2026-12')).toBe('Dec 2026')
    expect(monthYearWords('2026-09-14')).toBe('Sep 2026')
    expect(monthYearWords('2027-01-01T00:00:00.000Z')).toBe('Jan 2027')
  })

  it('is null for anything else, so no wrong month is shown', () => {
    expect(monthYearWords('')).toBeNull()
    expect(monthYearWords('2026-13')).toBeNull()
    expect(monthYearWords('2026-00')).toBeNull()
    expect(monthYearWords('202612')).toBeNull()
  })
})
