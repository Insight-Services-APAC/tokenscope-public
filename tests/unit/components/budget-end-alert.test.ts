// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import BudgetEndAlert from '../../../app/components/projects/BudgetEndAlert.vue'
import GettingStarted from '../../../app/components/projects/GettingStarted.vue'

const PROJECT = '9a1e0000-0000-4000-8000-0000000000a1'

const renewal = { monthly_usd: '2000.00', total_usd: '6000.00', months: 3, from: '2027-01-01T00:00:00.000000Z', until: '2027-03-31T12:00:00.000000Z', first_day: '2027-01-01', last_day: '2027-03-31', recent: { months: 3, average_usd: '1870.00' } }
const alert = (over: Record<string, unknown> = {}) => ({
  last_budget_day: '2026-12-31',
  project_last_day: '2027-03-31',
  days_left: 10,
  renewal,
  ...over,
})

const STUBS = {
  UiButton: { props: ['disabled'], emits: ['click'], template: '<button :disabled="disabled" @click="$emit(\'click\')"><slot /></button>' },
  UiCard: { template: '<div><slot /></div>' },
  UiEyebrow: { template: '<div><slot /></div>' },
  UiCodeBlock: { props: ['code'], template: '<pre data-testid="codeblock">{{ code }}</pre>' },
}

function mountAlert(a = alert(), fetch = vi.fn().mockResolvedValue({})) {
  vi.stubGlobal('$fetch', fetch)
  const w = mount(BudgetEndAlert, { props: { projectId: PROJECT, projectName: 'Harbour Portal', alert: a }, global: { stubs: STUBS } })
  return { w, fetch }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the budget end alert', () => {
  it('says which day the budget ends, what happens after it, and where the amount comes from', () => {
    const { w } = mountAlert()
    expect(w.get('[data-testid="budget-end-title"]').text()).toContain('This budget ends on 31 Dec (UTC) and nothing follows it.')
    expect(w.get('[data-testid="budget-end-body"]').text()).toContain('From 1 Jan, usage on Harbour Portal will show as "no budget set"')
    expect(w.get('[data-testid="budget-end-body"]').text()).toContain('The project itself runs to 31 Mar 2027.')
    const source = w.get('[data-testid="budget-end-source"]').text()
    expect(source).toContain("Renewing keeps the last budget's monthly rate")
    expect(source).toContain("Suggested from this project's own spend in the last three settled months ($1,870 a month on average).")
  })

  it('shows the months there are when fewer than three have settled, and no line when there are none', () => {
    const one = mountAlert(alert({ renewal: { ...renewal, recent: { months: 2, average_usd: '900.00' } } }))
    expect(one.w.get('[data-testid="budget-end-source"]').text()).toContain('in the last 2 settled months ($900 a month on average)')
    const single = mountAlert(alert({ renewal: { ...renewal, recent: { months: 1, average_usd: '900.00' } } }))
    expect(single.w.get('[data-testid="budget-end-source"]').text()).toContain('in the last settled month')
    const none = mountAlert(alert({ renewal: { ...renewal, recent: null } }))
    const text = none.w.get('[data-testid="budget-end-source"]').text()
    expect(text).not.toContain('Suggested from')
    expect(text).toContain("Renewing keeps the last budget's monthly rate")
  })

  it('Renew sends the period total at the exact stored bounds, not midnights made from days', async () => {
    const { w, fetch } = mountAlert()
    expect(w.get('[data-testid="budget-end-renew"]').text()).toBe('Renew: Jan to Mar at $2,000 a month ($6,000 in all)')
    await w.get('[data-testid="budget-end-renew"]').trigger('click')
    await flushPromises()
    expect(fetch).toHaveBeenCalledWith('/api/v1/allocations', {
      method: 'POST',
      body: { project_id: PROJECT, budget_usd: '6000.00', effective: '[2027-01-01T00:00:00.000000Z,2027-03-31T12:00:00.000000Z)' },
    })
    expect(w.emitted('changed')).toHaveLength(1)
  })

  it('Set a different budget opens the form with the renewal period and sends what the manager types', async () => {
    const { w, fetch } = mountAlert()
    expect(w.find('[data-testid="budget-end-form"]').exists()).toBe(false)
    await w.get('[data-testid="budget-end-set"]').trigger('click')
    expect((w.get('[data-testid="budget-end-amount"]').element as HTMLInputElement).value).toBe('6000.00')
    expect((w.get('[data-testid="budget-end-until"]').element as HTMLInputElement).value).toBe('2027-04-01')
    await w.get('[data-testid="budget-end-amount"]').setValue('1500')
    await w.get('[data-testid="budget-end-until"]').setValue('2027-03-01')
    await w.get('[data-testid="budget-end-save"]').trigger('click')
    await flushPromises()
    expect(fetch).toHaveBeenCalledWith('/api/v1/allocations', {
      method: 'POST',
      body: { project_id: PROJECT, budget_usd: '1500', effective: '[2027-01-01T00:00:00.000000Z,2027-03-01T00:00:00Z)' },
    })
  })

  it('changing only the amount keeps both stored bounds exactly; a changed date becomes UTC midnight', async () => {
    const { w, fetch } = mountAlert()
    await w.get('[data-testid="budget-end-set"]').trigger('click')
    await w.get('[data-testid="budget-end-amount"]').setValue('4500')
    await w.get('[data-testid="budget-end-save"]').trigger('click')
    await flushPromises()
    expect(fetch).toHaveBeenLastCalledWith('/api/v1/allocations', {
      method: 'POST',
      body: { project_id: PROJECT, budget_usd: '4500', effective: '[2027-01-01T00:00:00.000000Z,2027-03-31T12:00:00.000000Z)' },
    })
    await w.get('[data-testid="budget-end-from"]').setValue('2027-01-05')
    await w.get('[data-testid="budget-end-save"]').trigger('click')
    await flushPromises()
    expect(fetch).toHaveBeenLastCalledWith('/api/v1/allocations', {
      method: 'POST',
      body: { project_id: PROJECT, budget_usd: '4500', effective: '[2027-01-05T00:00:00Z,2027-03-31T12:00:00.000000Z)' },
    })
  })

  it('the form will not send a bad amount or a period that ends before it starts', async () => {
    const { w } = mountAlert()
    await w.get('[data-testid="budget-end-set"]').trigger('click')
    expect(w.get('[data-testid="budget-end-save"]').attributes('disabled')).toBeUndefined()
    await w.get('[data-testid="budget-end-amount"]').setValue('')
    expect(w.get('[data-testid="budget-end-save"]').attributes('disabled')).toBeDefined()
    await w.get('[data-testid="budget-end-amount"]').setValue('100')
    expect(w.get('[data-testid="budget-end-save"]').attributes('disabled')).toBeUndefined()
    await w.get('[data-testid="budget-end-until"]').setValue('2026-12-01')
    expect(w.get('[data-testid="budget-end-save"]').attributes('disabled')).toBeDefined()
  })

  it('It is meant to end stores the answer against this budget end', async () => {
    const { w, fetch } = mountAlert()
    await w.get('[data-testid="budget-end-meant"]').trigger('click')
    await flushPromises()
    expect(fetch).toHaveBeenCalledWith(`/api/v1/projects/${PROJECT}/budget-end-ack`, { method: 'POST', body: { budget_end_day: '2026-12-31' } })
    expect(w.emitted('changed')).toHaveLength(1)
  })

  it('shows a refusal from the server and does not reload on a confirmed rejection', async () => {
    const refused = Object.assign(new Error('no'), { statusCode: 403, data: { data: { detail: 'Only this project\'s managers or an admin can do this.' } } })
    const { w } = mountAlert(alert(), vi.fn().mockRejectedValue(refused))
    await w.get('[data-testid="budget-end-renew"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="budget-end-error"]').text()).toContain('managers or an admin')
    expect(w.emitted('changed')).toBeUndefined()
  })

  it('after the last day the words are in the past tense', () => {
    const { w } = mountAlert(alert({ days_left: -3 }))
    expect(w.get('[data-testid="budget-end-title"]').text()).toContain('This budget ended on 31 Dec')
    expect(w.get('[data-testid="budget-end-body"]').text()).toContain('Since 1 Jan, usage on Harbour Portal shows as')
  })

})

describe('the getting started strip', () => {
  const strip = {
    day: 3,
    days: 14,
    checks: [
      { key: 'budget', ok: true, title: 'Budget set', detail: '$2000.00', action: null },
      { key: 'members', ok: false, title: '4 of 5 members are sending usage', detail: '1 member has no device sending usage yet.', action: 'open-members' },
      { key: 'repo', ok: false, title: 'No repo is tagged yet', detail: 'Run the command below in the repo.', action: 'copy-command' },
      { key: 'usage', ok: true, title: 'First tagged usage arrived', detail: '2026-12-03, $14.20', action: null },
    ],
  }

  it('shows the day, the four checks, and one action on each failing check', async () => {
    const w = mount(GettingStarted, { props: { strip, projectName: 'Harbour Portal' }, global: { stubs: STUBS } })
    expect(w.text()).toContain('Getting started · day 3 of 14')
    expect(w.findAll('li')).toHaveLength(4)
    expect(w.get('[data-testid="getting-started-usage"]').text()).toContain('3 Dec, $14.20')
    expect(w.get('[data-testid="getting-started-budget"]').text()).toContain('$2,000.00')
    expect(w.get('[data-testid="getting-started-command"]').text()).toBe('/plugin:tokenscope:tokenscope:project')
    expect(w.find('[data-testid="getting-started-budget"] button').exists()).toBe(false)
    await w.get('[data-testid="getting-started-see-members"]').trigger('click')
    expect(w.emitted('open-members')).toHaveLength(1)
  })

  it('does not rely on colour alone: each check says whether it is done', () => {
    const w = mount(GettingStarted, { props: { strip, projectName: 'Harbour Portal' }, global: { stubs: STUBS } })
    expect(w.get('[data-testid="getting-started-budget"]').text()).toContain('Done:')
    expect(w.get('[data-testid="getting-started-repo"]').text()).toContain('Not done yet:')
  })

  it('a missing budget offers Set a budget', async () => {
    const withoutBudget = { ...strip, checks: [{ key: 'budget', ok: false, title: 'No budget set yet', detail: '', action: 'set-budget' }] }
    const w = mount(GettingStarted, { props: { strip: withoutBudget, projectName: 'Harbour Portal' }, global: { stubs: STUBS } })
    await w.get('[data-testid="getting-started-set-budget"]').trigger('click')
    expect(w.emitted('open-budget')).toHaveLength(1)
  })
})
