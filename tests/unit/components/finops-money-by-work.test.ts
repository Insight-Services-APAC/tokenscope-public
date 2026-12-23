// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import MoneyByWork from '../../../app/components/finops/MoneyByWork.vue'
import { WINDOW_TO_MONTH } from '../../../shared/finops/levers'
import { WORK_COPY, type MoneyByWorkBody, type MoneyRow } from '../../../shared/finops/work-kinds'
import { usdWhole } from '../../../app/utils/finops-format'

const view = (rows: MoneyRow[], usd = rows.reduce((a, r) => a + r.usd, 0)) =>
  mount(MoneyByWork, {
    props: { money: { leverDay: '2026-12-20', usd, people: 9, rows } satisfies MoneyByWorkBody, leverSpendUsd: 500 },
    global: { stubs: { UiCard: { template: '<section><slot /></section>' } } },
  })

describe('Where the money goes', () => {
  it('shows each kind a month, its share and what to do, and says what the savings are worked out from', () => {
    const w = view([{ key: 'coding', usd: 750, people: 9 }, { key: 'review', usd: 250, people: 6 }])
    const review = w.get('[data-testid="finops-money-review"]')
    expect(review.text()).toContain('25%')
    expect(review.text()).toContain(usdWhole(250 * WINDOW_TO_MONTH))
    expect(review.text()).toContain(WORK_COPY.review.advice)
    expect(review.get('a').attributes('href')).toMatch(/^https:\/\/docs\.github\.com\//)
    expect(w.text()).toContain(`About ${usdWhole(1000 * WINDOW_TO_MONTH)} a month`)
    expect(w.text()).toContain(`${usdWhole(500 * WINDOW_TO_MONTH)} a month measured in coding sessions`)
  })
  it('with no spend says so and draws no table', () => {
    const w = view([])
    expect(w.text()).toContain('No spend in the window.')
    expect(w.find('table').exists()).toBe(false)
  })
  it('with usage that has no price, says "at least" for the total and that row only', () => {
    const w = mount(MoneyByWork, {
      props: { money: { leverDay: '2026-12-20', usd: 1000, people: 9, lower_bound: true, rows: [{ key: 'coding', usd: 750.9, people: 9, lower_bound: true }, { key: 'review', usd: 249.1, people: 6 }] }, leverSpendUsd: 500 },
      global: { stubs: { UiCard: { template: '<section><slot /></section>' } } },
    })
    expect(w.text()).toContain(`Spend is at least ${usdWhole(Math.floor(1000 * WINDOW_TO_MONTH))} a month`)
    expect(w.text()).toContain('Some usage has no price yet, so it is not in this total.')
    expect(w.text()).toContain('Share of priced spend')
    expect(w.get('[data-testid="finops-money-coding"]').text()).toContain(`at least ${usdWhole(Math.floor(750.9 * WINDOW_TO_MONTH))}`)
    expect(w.get('[data-testid="finops-money-review"]').text()).not.toContain('at least')
  })
  it('with only usage that has no price, the cost is unknown: never $0, never "No spend"', () => {
    const w = mount(MoneyByWork, {
      props: { money: { leverDay: '2026-12-20', usd: 0, people: 5, lower_bound: true, rows: [{ key: 'coding', usd: 0, people: 5, lower_bound: true }] }, leverSpendUsd: 500 },
      global: { stubs: { UiCard: { template: '<section><slot /></section>' } } },
    })
    expect(w.text()).toContain('has no price yet, so its cost is unknown')
    const row = w.get('[data-testid="finops-money-coding"]').text()
    expect(row).toContain('Unknown')
    expect(row).not.toMatch(/\$0|0\.0%/)
    expect(w.text()).not.toContain('No spend')
  })
})
