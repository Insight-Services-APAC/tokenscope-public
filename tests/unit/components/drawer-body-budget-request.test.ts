import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import DrawerBodyBudgetRequest from '../../../app/components/inbox/DrawerBodyBudgetRequest.vue'

const clock = vi.hoisted(() => ({ today: '2026-12-10' as string | null }))
vi.mock('../../../app/composables/useServerClock', async () => {
  const { computed } = await import('vue')
  return { useServerClock: () => ({ today: computed(() => clock.today) }) }
})

const stubs = { UiButton: { props: ['to'], template: '<a :href="to" data-testid="budget-request-open-project"><slot /></a>' } }
const request = {
  quota_request_id: '9a1e0000-0000-4000-8000-000000000001',
  project_code: 'ACME-1',
  project_name: 'Acme',
  requester_name: 'Ada',
  amount_usd: '50',
  reason: 'Load tests',
}

describe('DrawerBodyBudgetRequest', () => {
  it('a manager’s request item links to the Manage drawer', () => {
    const w = mount(DrawerBodyBudgetRequest, { props: { category: 'quota-request', body: request }, global: { stubs } })
    expect(w.find('[data-testid="budget-request-facts"]').text()).toContain('Ada asked for $50.00 a month more budget on Acme')
    expect(w.find('[data-testid="budget-request-open-project"]').attributes('href')).toBe('/projects/ACME-1#manage')
    expect(w.find('[data-testid="budget-request-no-manager"]').exists()).toBe(false)
  })

  it('an admin-routed item explains the missing manager and links to the project page, which opens for an admin in scope', () => {
    const w = mount(DrawerBodyBudgetRequest, {
      props: { category: 'quota-request', body: { ...request, routing_scope: 'region:x' } },
      global: { stubs },
    })
    expect(w.find('[data-testid="budget-request-no-manager"]').text()).toContain('where Manage opens for you as an admin')
    expect(w.find('[data-testid="budget-request-open-project"]').attributes('href')).toBe('/projects/ACME-1#manage')
  })

  it('the requester’s decision item names the amount added', () => {
    const w = mount(DrawerBodyBudgetRequest, {
      props: {
        category: 'quota-request-decided',
        body: { ...request, decision: 'approved', amount_usd: '50.00', approved_amount_usd: '40.00', note: 'Half now' },
      },
      global: { stubs },
    })
    const text = w.find('[data-testid="budget-request-decision"]').text()
    expect(text).toContain('went up by $40.00 a month')
    expect(text).toContain('you asked for $50.00')
    expect(w.text()).not.toMatch(/quota/i)
  })

  it('a waiting request says the month an approval now adds it from, the server month; none when the clock is unknown', () => {
    clock.today = '2026-12-10'
    const w = mount(DrawerBodyBudgetRequest, { props: { category: 'quota-request', body: request }, global: { stubs } })
    expect(w.find('[data-testid="budget-request-from"]').text()).toContain('added from Dec 2026')
    clock.today = null
    const unknown = mount(DrawerBodyBudgetRequest, { props: { category: 'quota-request', body: request }, global: { stubs } })
    expect(unknown.find('[data-testid="budget-request-from"]').exists()).toBe(false)
    clock.today = '2026-12-10'
  })

  it('an approved decision says the month the amount was added from', () => {
    const w = mount(DrawerBodyBudgetRequest, {
      props: { category: 'quota-request-decided', body: { ...request, decision: 'approved', approved_amount_usd: '50', from_month: '2026-12' } },
      global: { stubs },
    })
    expect(w.find('[data-testid="budget-request-decision"]').text()).toContain('went up by $50.00 a month from Dec 2026')
  })
})
