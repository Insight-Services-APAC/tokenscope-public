import { describe, expect, it } from 'vitest'
import { velocityOf, velocityWindows } from '../../../server/usage/consumption'

describe('project velocity compares settled days, never a young calendar week', () => {
  it('the current window is the last seven settled days and the baseline the 28 days before', () => {
    expect(velocityWindows('2026-12-08')).toEqual({
      currentFrom: '2026-12-02',
      baselineFrom: '2026-11-04',
      through: '2026-12-08',
    })
  })

  it('a Monday reads the full last seven days, so steady spend shows no drop', () => {
    const v = velocityOf({ current: 700, baseline: 2800, hasHistory: true }, 0.25)
    expect(v.delta_pct).toBe(0)
    expect(v.trailing_mean_usd).toBe('700.00')
    expect(v.is_flagged).toBe(false)
  })

  it('flags a rise at or above the threshold', () => {
    const v = velocityOf({ current: 1000, baseline: 2800, hasHistory: true }, 0.25)
    expect(v.delta_pct).toBeCloseTo(0.4286, 4)
    expect(v.is_flagged).toBe(true)
  })

  it('says nothing with fewer than five weeks of history', () => {
    const v = velocityOf({ current: 50, baseline: 400, hasHistory: false }, 0.25)
    expect(v.delta_pct).toBeNull()
    expect(v.is_flagged).toBe(false)
  })

  it('says nothing when the baseline weeks were empty', () => {
    expect(velocityOf({ current: 50, baseline: 0, hasHistory: true }, 0.25).delta_pct).toBeNull()
  })
})
