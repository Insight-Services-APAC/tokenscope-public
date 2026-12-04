import { describe, it, expect } from 'vitest'
import {
  isoWeekLabel,
  shortDay,
  categoryUnion,
  trailingMean,
  trailingRatioMean,
} from '../../../app/components/reporting/charts/chart-utils'

describe('isoWeekLabel', () => {
  it('relabels an ISO week to its Monday date (UTC, en-US MMM DD)', () => {
    expect(isoWeekLabel('2026-W01')).toBe('Dec 29')
  })

  it('returns a MMM DD shape for any valid ISO week', () => {
    expect(isoWeekLabel('2026-W27')).toMatch(/^[A-Z][a-z]{2} \d{2}$/)
    expect(isoWeekLabel('2026-W52')).toMatch(/^[A-Z][a-z]{2} \d{2}$/)
  })

  it('is year-unambiguous — the same week number in different years maps to different Mondays', () => {
    expect(isoWeekLabel('2025-W27')).not.toBe(isoWeekLabel('2026-W27'))
  })

  it('passes non-ISO-week input through unchanged (defensive)', () => {
    expect(isoWeekLabel('not-a-week')).toBe('not-a-week')
    expect(isoWeekLabel('2026-07')).toBe('2026-07')
    expect(isoWeekLabel('')).toBe('')
  })
})

describe('shortDay + categoryUnion (sanity)', () => {
  it('shortDay writes an ISO day as words, leaves other strings alone', () => {
    expect(shortDay('2026-07-03')).toBe('3 Jul')
    expect(shortDay('W27')).toBe('W27')
  })

  it('categoryUnion returns the sorted union of x-values', () => {
    expect(categoryUnion([[{ x: '2026-07-02' }, { x: '2026-07-01' }], [{ x: '2026-07-03' }, { x: '2026-07-01' }]])).toEqual([
      '2026-07-01',
      '2026-07-02',
      '2026-07-03',
    ])
  })
})

describe('trailingMean', () => {
  it('holds back until a FULL window sits behind the point', () => {
    const out = trailingMean([1, 2, 3, 4, 5, 6, 7, 8], 7)
    expect(out.slice(0, 6)).toEqual([null, null, null, null, null, null])
    expect(out[6]).toBeCloseTo(4, 10)
    expect(out[7]).toBeCloseTo(5, 10)
  })

  it('CANCELS a weekly cycle rather than smoothing it — the whole point of seven', () => {
    const week = [100, 100, 100, 100, 100, 0, 0]
    const out = trailingMean([...week, ...week, ...week], 7)
    const drawn = out.filter((v): v is number => v !== null)
    expect(drawn).toHaveLength(15)
    for (const v of drawn) expect(v).toBeCloseTo(500 / 7, 10)
  })

  it('a five-day window does NOT cancel it — proving seven is load-bearing', () => {
    const week = [100, 100, 100, 100, 100, 0, 0]
    const five = trailingMean([...week, ...week, ...week], 5).filter((v): v is number => v !== null)
    expect(Math.max(...five)).toBeGreaterThan(Math.min(...five))
  })

  it('yields null for any window containing a hole, never a partial-window mean', () => {
    const out = trailingMean([1, 2, 3, 4, 5, 6, 7, null, 9, 10, 11, 12, 13, 14], 7)
    expect(out[6]).toBeCloseTo(4, 10)
    expect(out.slice(7, 14)).toEqual([null, null, null, null, null, null, null])
  })

  it('returns all nulls for a nonsense window rather than throwing', () => {
    expect(trailingMean([1, 2, 3], 0)).toEqual([null, null, null])
  })
})

describe('trailingRatioMean', () => {
  it('is Σnumerator ÷ Σdenominator, not the mean of the daily ratios', () => {
    const devs = [1, 1, 1, 1, 1, 1, 9]
    expect(trailingRatioMean([100, 100, 100, 100, 100, 100, 900], devs, 7)[6]).toBeCloseTo(
      1500 / 15,
      10,
    )
    expect(trailingRatioMean([100, 100, 100, 100, 100, 100, 1800], devs, 7)[6]).toBeCloseTo(
      2400 / 15,
      10,
    )
  })

  it('keeps the window seven CALENDAR days across a day with no denominator', () => {
    const out = trailingRatioMean([50, 0, 50, 50, 50, 50, 50], [1, 0, 1, 1, 1, 1, 1], 7)
    expect(out[6]).toBeCloseTo(300 / 6, 10)
  })

  it('yields null for a week with no denominator at all, never 0', () => {
    expect(trailingRatioMean([0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0], 7)[6]).toBeNull()
  })

  it('holds back until a full window sits behind the point', () => {
    expect(trailingRatioMean([1, 1, 1], [1, 1, 1], 7)).toEqual([null, null, null])
  })
})
