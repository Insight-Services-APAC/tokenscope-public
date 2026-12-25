// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import ProjectBudgetCard from '../../../app/components/projects/page/ProjectBudgetCard.vue'

const stubs = { InfoDot: { template: '<div><slot /></div>' }, UiButton: true }
const card = (coverage: unknown) =>
  mount(ProjectBudgetCard, {
    props: { outlook: null, state: 'loading', providerStates: [{ vendor: 'anthropic', state: 'estimated' }], coverage } as never,
    global: { stubs },
  })
const cov = (over: Record<string, unknown>) => ({ applicable: true, denominator: 3, connected: 3, nonConnected: 0, stale: false, ...over })

describe('what the figures are, on the Budget card', () => {
  it('says estimated and coverage in words, with nothing on the card itself', () => {
    const w = card(cov({ denominator: null }))
    expect(w.get('[data-testid="budget-settling"]').text()).toBe('Anthropic: estimated, month in progress.')
    expect(w.get('[data-testid="budget-coverage"]').text()).toContain('we cannot say how many of them this figure covers')
  })
  it('keeps one quiet line for an actual gap, and no line when all are covered', () => {
    const ready = (coverage: unknown) =>
      mount(ProjectBudgetCard, {
        props: {
          outlook: { frame: { kind: 'month', from: '2026-12-01', to: '2026-12-31', today: '2026-12-24', since_label: 'this month' }, project: { ended: false }, used_usd: '1.00', budget_usd: '10.00', forecast_end_usd: null } as never,
          state: 'ready', coverage: coverage as never,
        },
        global: { stubs },
      })
    expect(ready(cov({ connected: 2 })).get('[data-testid="budget-coverage-gap"]').text()).toBe('Covers 2 of 3 GitHub organisations.')
    expect(ready(cov({})).find('[data-testid="budget-coverage-gap"]').exists()).toBe(false)
  })
})
