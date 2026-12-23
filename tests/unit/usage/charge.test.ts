import { describe, expect, it } from 'vitest'
import { addCharges, billCharge, chargeCsv, chargeGap, chargeOf, incompleteFlag, knownCharge } from '../../../server/usage/spend/charge'
import { cardsToCsv, type CostCentreCard } from '../../../server/reporting/cost-centres'
import { daysWithAPrice } from '../../../server/ai-budget/forecast-loader'

describe('an amount that may have no price', () => {
  it('is unknown when none of it is priced, a floor when some is, and a known $0 with no row', () => {
    expect(chargeOf(null, false, 0)).toEqual({ usd: null, complete: false })
    expect(chargeOf('4', false, null)).toEqual({ usd: 4, complete: false })
    expect(chargeOf(null, null, null)).toEqual({ usd: 0, complete: true })
  })

  it('adds up to unknown only when nothing in it is known', () => {
    expect(addCharges(chargeOf(null, false, 0), knownCharge(11))).toEqual({ usd: 11, complete: false })
    expect(addCharges(chargeOf(null, false, 0), undefined)).toEqual({ usd: null, complete: false })
    expect(addCharges()).toEqual({ usd: 0, complete: true })
  })

  it('is exact when the remainder makes up for a person with no price, and may fall when only the remainder is there', () => {
    const person = chargeOf(4, true, 1)
    const remainder = chargeOf(6, true, -1)
    expect([chargeGap(person), chargeGap(remainder)]).toEqual([true, 'may-fall'])
    expect(addCharges(person, remainder)).toEqual({ usd: 10, complete: true })
    expect(chargeGap(addCharges(remainder, knownCharge(5)))).toBe('may-fall')
    expect(addCharges(chargeOf(0, true, 1), chargeOf(0, true, -1))).toEqual({ usd: 0, complete: true })
  })

  it('stays a floor when a day with no total is added to days that cancel', () => {
    const all = addCharges(chargeOf(4, true, 1), chargeOf(6, true, -1), chargeOf(null, false, 0))
    expect(all).toMatchObject({ usd: 10, complete: false })
    expect(chargeGap(all)).toBe(true)
    const mixed = chargeOf(4, false, 1)
    expect(addCharges(mixed, chargeOf(6, true, -1)).complete).toBe(false)
  })

  it('reads an incomplete row as unpriced only for a provider that can leave a line without a price', () => {
    expect(billCharge('openai', 0, false)).toEqual({ usd: null, complete: false })
    expect(billCharge('github', 0, false)).toEqual({ usd: 0, complete: true })
  })

  it('is flagged only when incomplete, and written as a word in a file', () => {
    expect(incompleteFlag(knownCharge(3))).toEqual({})
    expect(incompleteFlag({ usd: null, complete: false })).toEqual({ chargeIncomplete: true })
    expect([chargeCsv(null), chargeCsv(0)]).toEqual(['unknown', '0.00'])
  })
})

describe('the Business Unit cards file', () => {
  const card = (over: Partial<CostCentreCard>): CostCentreCard => ({
    id: '9a1e0000-0000-4000-8000-000000000001', code: 'a', displayName: 'A', regionCode: 'ra', burnUsd: 1, chargeUsd: 2, allocationUsd: 0,
    utilisation: null, exhaustionDate: null, forecast: null, asOfDate: null, ...over,
  })
  const file = (cards: CostCentreCard[]) => cardsToCsv(cards, { month: '2026-11', asOfDate: null }).split('\n').slice(1)

  it('is the same file as before when every amount has a price', () => {
    expect(file([card({})])).toEqual([
      'cost_centre,region,burn_usd,charge_usd,allocation_usd,utilisation_pct,exhaustion_date,projected_month_end_usd',
      'A,ra,1.00,2.00,0.00,n/a,n/a,n/a',
      '',
    ])
  })

  it('says for each unit whether its charge is complete, once one is not', () => {
    const lines = file([card({}), card({ displayName: 'B', chargeIncomplete: true }), card({ displayName: 'C', chargeUsd: null, chargeIncomplete: true })])
    expect(lines[0]).toMatch(/,charge_state$/)
    expect(lines.slice(1, 4).map((l) => l.split(',')).map((c) => [c[0], c[3], c.at(-1)])).toEqual([
      ['A', '2.00', 'complete'],
      ['B', '2.00', 'at least'],
      ['C', 'unknown', 'unknown'],
    ])
  })
})

describe('the settled days a forecast averages', () => {
  it('leave out a day with no price at all, and keep a part-priced one and a real $0', () => {
    const rows = [
      { day: '2026-11-01', usd: 0, complete: false },
      { day: '2026-11-02', usd: 4, complete: false },
      { day: '2026-11-03', usd: 0, complete: true },
    ]
    expect(daysWithAPrice(['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04'], rows)).toEqual(['2026-11-02', '2026-11-03', '2026-11-04'])
  })
})
