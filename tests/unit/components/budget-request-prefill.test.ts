// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { mount } from '@vue/test-utils'
import BudgetRequestCard from '../../../app/components/projects/BudgetRequestCard.vue'
import { buildOutlook, resolveOutlookFrame } from '../../../server/projects/outlook'

const PID = '9a1e0000-0000-4000-8000-0000000000a1'
const STUBS = {
  UiButton: { props: ['disabled'], emits: ['click'], template: '<button :disabled="disabled" @click="$emit(\'click\')"><slot /></button>' },
}

function outlookOf(daily: Record<string, number>, budget: number) {
  const facts = { createdDay: '2026-07-01', endDay: '2026-07-31', firstSpendDay: null, ended: false }
  return buildOutlook({
    project: { id: PID, code: 'ATLAS', display_name: 'Atlas' },
    facts,
    frame: resolveOutlookFrame(facts, '2026-07-03'),
    today: '2026-07-03',
    settledThrough: '2026-07-03',
    reads: { daily: new Map(Object.entries(daily)), budgetUsd: budget, kinds: [], tools: [], dollarsIncomplete: null },
    pending: null,
  })
}

const mountCard = (prefill: ReturnType<typeof outlookOf>['budget_request_prefill'] | undefined) => {
  vi.stubGlobal('$fetch', vi.fn())
  vi.stubGlobal('fmtUsd', (v: string) => `$${v}`)
  return mount(BudgetRequestCard, {
    props: { projectId: PID, ended: false, mine: [], requestsState: 'ready', prefill },
    global: { stubs: STUBS, mocks: { fmtUsd: (v: string) => `$${v}` } },
  })
}

afterEach(() => vi.unstubAllGlobals())

describe('budget request form prefill', () => {
  it('opens filled with the outlook overshoot and a reason carrying the sentence figures', () => {
    const o = outlookOf({ '2026-07-01': 100, '2026-07-02': 100 }, 1000)
    const w = mountCard(o.budget_request_prefill)
    expect((w.find('[data-testid="budget-request-amount"]').element as HTMLInputElement).value).toBe('2000')
    const reason = (w.find('[data-testid="budget-request-reason"]').element as HTMLInputElement).value
    expect(reason).toContain('$200 of the $1,000 budget')
    expect(reason).toContain('$3,000, $2,000 over')
    expect(o.sentence).toContain('At this pace it ends at $3,000, $2,000 over the $1,000 budget.')
  })

  it('opens empty with no prefill', () => {
    const w = mountCard(null)
    expect((w.find('[data-testid="budget-request-amount"]').element as HTMLInputElement).value).toBe('')
    expect((w.find('[data-testid="budget-request-reason"]').element as HTMLInputElement).value).toBe('')
  })

  it('a prefill that arrives later fills the form, but never over what the person typed', async () => {
    const o = outlookOf({ '2026-07-01': 100, '2026-07-02': 100 }, 1000)
    const w = mountCard(null)
    await w.setProps({ prefill: o.budget_request_prefill })
    expect((w.find('[data-testid="budget-request-amount"]').element as HTMLInputElement).value).toBe('2000')
    await w.find('[data-testid="budget-request-amount"]').setValue('120')
    await w.setProps({ prefill: { amount_usd: '900', reason: 'x' } })
    expect((w.find('[data-testid="budget-request-amount"]').element as HTMLInputElement).value).toBe('120')
  })
})
