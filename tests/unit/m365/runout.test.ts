import { describe, it, expect } from 'vitest'
import { prepaidRunout } from '../../../server/m365/runout'

const days = (n: number, credits: number) =>
  Array.from({ length: n }, (_, i) => ({ day: `2026-11-${String(17 - i).padStart(2, '0')}`, credits }))

describe('prepaid run-out (spec section 4)', () => {
  it('burn = mean of the last 7 settled days x the prepaid share; run-out = remaining / burn', () => {
    const r = prepaidRunout({ settledDays: days(10, 1_000), funding: { prepaid: 750, overage: 250 }, prepaidRemaining: 7_500 })
    expect(r).toMatchObject({ kind: 'projection', dailyBurn: 750, remaining: 7_500, days: 10 })
    if (r.kind === 'projection') expect(r.basisDays).toHaveLength(7)
  })

  it('takes the 7 newest days, whatever order they arrive in', () => {
    const settled = [...days(7, 100), { day: '2026-10-01', credits: 100_000 }].reverse()
    const r = prepaidRunout({ settledDays: settled, funding: { prepaid: 1 }, prepaidRemaining: 700 })
    expect(r).toMatchObject({ kind: 'projection', dailyBurn: 100, days: 7 })
  })

  it('classes other than prepaid and overage do not change the share', () => {
    const r = prepaidRunout({ settledDays: days(7, 100), funding: { prepaid: 1, nonBillable: 50 }, prepaidRemaining: 100 })
    expect(r).toMatchObject({ kind: 'projection', dailyBurn: 100 })
  })

  it('no projection: too few days, no funding, no prepaid balance, no burn', () => {
    expect(prepaidRunout({ settledDays: days(2, 1), funding: { prepaid: 1 }, prepaidRemaining: 1 })).toEqual({ kind: 'none', reason: 'too-few-days' })
    expect(prepaidRunout({ settledDays: days(7, 1), funding: {}, prepaidRemaining: 1 })).toEqual({ kind: 'none', reason: 'no-funding' })
    expect(prepaidRunout({ settledDays: days(7, 1), funding: { prepaid: 1 }, prepaidRemaining: null })).toEqual({ kind: 'none', reason: 'no-prepaid-balance' })
    expect(prepaidRunout({ settledDays: days(7, 0), funding: { prepaid: 1 }, prepaidRemaining: 1 })).toEqual({ kind: 'none', reason: 'no-burn' })
  })
})
