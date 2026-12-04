import { describe, it, expect } from 'vitest'
import { computeConcentration } from '../../../../server/reporting/across-regions'

function skewed(n: number): number[] {
  return Array.from({ length: n }, (_, i) => Math.round(10_000 / (i + 1) * 100) / 100)
}

describe('computeConcentration — the decile cohorts', () => {
  it('cohort[0] IS top1, and cohort[0]+cohort[1] IS top10 — exactly, not approximately', () => {
    const c = computeConcentration(skewed(207))
    const [top1, next9] = c.cohorts
    expect(top1!.label).toBe('Top 1%')
    expect(next9!.label).toBe('Next 9%')
    expect(top1!.sharePct).toBeCloseTo(c.top1, 12)
    expect(top1!.sharePct + next9!.sharePct).toBeCloseTo(c.top10, 12)
  })

  it('the four cohorts PARTITION the population and the money exactly', () => {
    for (const n of [207, 100, 63, 31, 30]) {
      const c = computeConcentration(skewed(n))
      const people = c.cohorts.reduce((a, x) => a + x.count, 0)
      const money = c.cohorts.reduce((a, x) => a + x.totalUsd, 0)
      const share = c.cohorts.reduce((a, x) => a + x.sharePct, 0)
      expect(people, `n=${n} people partition`).toBe(c.activeUsers)
      expect(money, `n=${n} money partition`).toBeCloseTo(c.totalUsd, 6)
      expect(share, `n=${n} shares sum to 1`).toBeCloseTo(1, 12)
    }
  })

  it('at n=207 the cut points are 2 / 19 / 83 / 103', () => {
    const c = computeConcentration(skewed(207))
    expect(c.cohorts.map((x) => x.count)).toEqual([2, 19, 83, 103])
    expect(c.cohorts.map((x) => x.label)).toEqual(['Top 1%', 'Next 9%', 'Next 40%', 'Bottom 50%'])
  })

  it('drops a band that rounds to zero width rather than printing "0 people · 0%"', () => {
    const c = computeConcentration(skewed(5))
    expect(c.cohorts.every((x) => x.count > 0)).toBe(true)
    expect(c.cohorts.map((x) => x.label)).not.toContain('Next 9%')
    expect(c.cohorts.reduce((a, x) => a + x.count, 0)).toBe(5)
  })

  it('an empty or zero-cost cohort yields no cohorts at all — never a fabricated split', () => {
    expect(computeConcentration([]).cohorts).toEqual([])
    expect(computeConcentration([0, 0, 0]).cohorts).toEqual([])
  })

  it('leaves the AEUF segments untouched — they answer a different question', () => {
    const c = computeConcentration(skewed(207))
    expect(c.segments.map((s) => s.key)).toEqual(['power', 'heavy', 'typical', 'light'])
    expect(c.segments.map((s) => s.count)).toEqual([10, 31, 114, 52])
  })
})
