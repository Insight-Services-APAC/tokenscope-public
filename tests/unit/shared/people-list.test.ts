// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { remainingAmount, restOfPeople, statedAmount, type PersonSpend } from '../../../shared/projects/people-list'

const firm = (usd: string) => ({ usd, floor: false })
const people = (n: number, usd: number): PersonSpend[] => Array.from({ length: n }, () => ({ usd }))

describe('what an amount for people says', () => {
  it('is firm to the cent, or a floor rounded down once from the exact sum', () => {
    expect(statedAmount({ usd: 9.099 })).toEqual({ cost_usd: '9.10' })
    expect(statedAmount({ usd: 9.099, unpriced: true })).toEqual({ cost_usd: '9.09', lower_bound: true })
    expect(statedAmount({ usd: 0.035, unpriced: true }, { usd: 0.035 }, { usd: 0.035 })).toEqual({ cost_usd: '0.10', lower_bound: true })
    expect(statedAmount({ usd: 0, unpriced: true })).toEqual({ cost_usd: '0.00', lower_bound: true })
  })
})

describe('the line for the people past the first five', () => {
  it('is there only when the list is longer than eight', () => {
    expect(restOfPeople(people(8, 1), firm('8.00'), [])).toBeNull()
    expect(restOfPeople(people(9, 1), firm('9.00'), [])).toEqual({ cost_usd: '4.00' })
  })

  it('takes the cents rounding leaves over, so the list adds up to a firm total, and nothing larger', () => {
    expect(restOfPeople(people(9, 1.004), firm('9.04'), [])).toEqual({ cost_usd: '4.04' })
    expect(restOfPeople(people(9, 1.004), firm('12.05'), ['3.01'])).toEqual({ cost_usd: '4.04' })
    expect(restOfPeople(people(9, 1.004), firm('60.00'), [])).toEqual({ cost_usd: '4.02' })
  })

  it('never goes below zero when people under a cent each round to more than they cost', () => {
    const rows = [...people(5, 0.006), ...people(4, 0.0001)]
    expect(restOfPeople(rows, firm('0.03'), [])).toEqual({ cost_usd: '0.00' })
  })

  it('is a floor only when one of its own people has usage with no price', () => {
    const rows = people(9, 1.004)
    const total = { usd: '9.03', floor: true }
    expect(restOfPeople([{ usd: 1.004, unpriced: true }, ...rows.slice(1)], total, [])).toEqual({ cost_usd: '4.02' })
    expect(restOfPeople([...rows.slice(0, 8), { usd: 1.004, unpriced: true }], total, [])).toEqual({ cost_usd: '4.01', lower_bound: true })
  })
})

describe('the line for people the viewer may not see', () => {
  it('leaves out agents and assigned usage, and never lifts a floor', () => {
    expect(remainingAmount([{ usd: 100.004 }, { usd: 140.004 }], firm('400.01'), ['100.00', '60.00'])).toEqual({ cost_usd: '240.01' })
    expect(remainingAmount([{ usd: 240.009, unpriced: true }], { usd: '400.00', floor: true }, ['100.00'])).toEqual({ cost_usd: '240.00', lower_bound: true })
  })

  it('an agent credit is taken off the total, not added to the people', () => {
    expect(remainingAmount([{ usd: 320 }], firm('400.00'), ['100.00', '-20.00'])).toEqual({ cost_usd: '320.00' })
  })
})
