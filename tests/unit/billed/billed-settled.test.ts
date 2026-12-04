import { describe, it, expect } from 'vitest'
import { settledOf } from '../../../server/billed/billed-settled'

describe('settledOf: two full UTC days after the day ended (same rule as m365 isSettled)', () => {
  const complete = ['2026-06-07', '2026-06-08', '2026-06-09', '2026-06-10']

  it('a day is settled once day + 3 <= today', () => {
    const r = settledOf(complete, new Date('2026-06-11T13:00:00Z'))
    expect(r.settledDays).toEqual(['2026-06-07', '2026-06-08'])
    expect(r.settledThrough).toBe('2026-06-08')
    expect(r.completeDays).toEqual(complete)
  })

  it('a day one day old is complete but not settled', () => {
    const r = settledOf(['2026-06-10'], new Date('2026-06-11T13:00:00Z'))
    expect(r.settledThrough).toBeNull()
    expect(r.completeDays).toEqual(['2026-06-10'])
  })

  it('takes now as a parameter: later now, later settled-through', () => {
    expect(settledOf(complete, new Date('2026-06-13T00:00:00Z')).settledThrough).toBe('2026-06-10')
  })
})

describe('settledOf: settledThrough never spans a gap', () => {
  it('stops at the first hole between settled days', () => {
    const r = settledOf(['2026-06-01', '2026-06-02', '2026-06-05', '2026-06-06'], new Date('2026-06-20T00:00:00Z'))
    expect(r.settledThrough).toBe('2026-06-02')
    expect(r.settledDays).toContain('2026-06-06')
  })
})
