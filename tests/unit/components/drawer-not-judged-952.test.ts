// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import DrawerBodyOverBudget from '../../../app/components/inbox/DrawerBodyOverBudget.vue'
import DrawerBodyNearlyUsed from '../../../app/components/inbox/DrawerBodyNearlyUsed.vue'

const stubs = { UiPbar: true, UiBadge: true }
const SINCE = '2026-11-29T05:00:00.000Z'

describe('budget drawers while hourly checks cannot judge (issue 952)', () => {
  it('over budget: says from when checks could not judge, and keeps the check the figures came from', () => {
    const w = mount(DrawerBodyOverBudget, {
      props: { body: { usedUsd: 150, capUsd: 100, otelPct: 1, checkedAt: '2026-11-29T03:00:00.000Z', notJudgedSince: SINCE } },
      global: { stubs },
    })
    const note = w.find('[data-testid="over-budget-not-judged"]')
    expect(note.exists()).toBe(true)
    expect(note.text()).toMatch(/^Checks since .+ could not judge this project: its month total is incomplete/)
    expect(note.text()).toContain('These figures are from the last check that could.')
    expect(w.find('[data-testid="over-budget-checked-at"]').exists()).toBe(true)
  })

  it('over budget: says nothing about skipped checks when every check judged', () => {
    const w = mount(DrawerBodyOverBudget, { props: { body: { usedUsd: 150, capUsd: 100 } }, global: { stubs } })
    expect(w.find('[data-testid="over-budget-not-judged"]').exists()).toBe(false)
  })

  it('nearly used: says the same when checks are skipped, and nothing otherwise', () => {
    const body = { usedUsd: 85, capUsd: 100, dayOfMonth: 20, daysInMonth: 30, month: '2026-11' }
    const skipped = mount(DrawerBodyNearlyUsed, { props: { body: { ...body, notJudgedSince: SINCE } }, global: { stubs } })
    expect(skipped.find('[data-testid="nearly-used-not-judged"]').text()).toMatch(/^Checks since .+ could not judge this project/)
    const judged = mount(DrawerBodyNearlyUsed, { props: { body }, global: { stubs } })
    expect(judged.find('[data-testid="nearly-used-not-judged"]').exists()).toBe(false)
  })
})
