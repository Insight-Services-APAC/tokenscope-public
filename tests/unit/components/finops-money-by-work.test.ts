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
})
