import { describe, it, expect } from 'vitest'
import { monthEnd, monthWithin, monthsWithin } from '../../../app/components/reporting/period-presets'

describe('months held to bounds', () => {
  it('a month ends on its own last day, February and December included', () => {
    expect(monthEnd('2026-02')).toBe('2026-02-28')
    expect(monthEnd('2028-02')).toBe('2028-02-29')
    expect(monthEnd('2026-12')).toBe('2026-12-31')
    expect(monthEnd('2026-07')).toBe('2026-07-31')
  })

  it('lists every month the bounds touch, and only those', () => {
    expect(monthsWithin({ from: '2026-06-22', to: '2026-08-01' })).toEqual(['2026-06', '2026-07', '2026-08'])
    expect(monthsWithin({ from: null, to: '2026-08-01' })).toEqual(['2026-08'])
    expect(monthsWithin({ from: '2025-12-15', to: '2026-01-10' })).toEqual(['2025-12', '2026-01'])
  })

  it('a month wholly inside keeps its key; one reaching outside is the days it shares with the bounds', () => {
    const b = { from: '2026-06-22', to: '2026-08-01' }
    expect(monthWithin('2026-07', b)).toEqual({ month: '2026-07', from: null, to: null })
    expect(monthWithin('2026-08', b)).toEqual({ month: null, from: '2026-08-01', to: '2026-08-01' })
    expect(monthWithin('2026-06', b)).toEqual({ month: null, from: '2026-06-22', to: '2026-06-30' })
  })
})
