import { describe, it, expect } from 'vitest'
import { sumAmounts, toolAmount } from '../../../app/components/usage/tool-amount'

describe('toolAmount', () => {
  it('states a priced amount, and never $0.00 for usage with no price', () => {
    expect(toolAmount({ usd: '12.00' })).toBe('$12.00')
    expect(toolAmount({ usd: '0.00' })).toBe('$0.00')
    expect(toolAmount({ usd: '0.00', under_cent: true })).toBe('under $0.01')
    expect(toolAmount(sumAmounts([{ usd: '0.00', under_cent: true }, { usd: '0.00' }]))).toBe('under $0.01')
    expect(toolAmount(sumAmounts([{ usd: '0.00', under_cent: true }, { usd: '1.50' }]))).toBe('$1.50')
    expect(toolAmount(sumAmounts(Array.from({ length: 4 }, () => ({ usd: '0.00', under_cent: true as const }))))).toBe('under $0.04')
    // why(invariant): a priced day of $1.006 reads $1.01, but a floor that holds it may only claim $1.00.
    expect(toolAmount(sumAmounts([{ usd: '1.01', exact_usd: '1.006000' }, { usd: '0.00', at_least_usd: '0.00', exact_usd: '0.000000' }]))).toBe('at least $1.00')
    expect(toolAmount(sumAmounts([{ usd: '1.01', exact_usd: '1.006000' }, { usd: '1.00', at_least_usd: '1.00', exact_usd: '1.004000' }]))).toBe('at least $2.01')
    expect(toolAmount({ usd: '12.01', at_least_usd: '12.00' })).toBe('at least $12.00')
    expect(toolAmount({ usd: '0.00', at_least_usd: '0.00' })).toBe('Unknown')
    expect(toolAmount({ usd: '0.00', at_least_usd: '0.00', unpriced_credits: 1300 })).toMatch(/1,300 credits/)
    expect(toolAmount({ usd: '0.00', at_least_usd: '0.00', unpriced_credits: 0 })).toBe('Unknown')
  })
})
