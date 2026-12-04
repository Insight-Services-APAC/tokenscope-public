// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import GoLiveChecklist from '../../../app/components/admin/GoLiveChecklist.vue'
import type { GoLiveChecklist as Checklist } from '../../../shared/admin/go-live'

const STUBS = { NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } }

function checklist(done: boolean[]): Checklist {
  const lines = done.map((d, i) => ({ key: `k${i}`, label: `Line ${i}`, done: d, action: d ? null : { label: 'Fix', to: `/admin/x${i}` } }))
  return { lines, done: done.filter(Boolean).length, total: lines.length }
}

describe('GoLiveChecklist', () => {
  it('opens with the count, a progress bar and a Fix link on each open line', () => {
    const w = mount(GoLiveChecklist, { props: { checklist: checklist([true, false, true]) }, global: { stubs: STUBS } })
    const root = w.get('[data-testid="admin-golive"]')
    expect(root.attributes('open')).toBeDefined()
    expect(w.get('[data-testid="admin-golive-heading"]').text()).toBe('Ready to go live: 2 of 3')
    expect(w.get('[role="progressbar"]').attributes('aria-valuenow')).toBe('2')
    expect(w.get('[data-testid="admin-golive-action-k1"]').attributes('href')).toBe('/admin/x1')
    expect(w.find('[data-testid="admin-golive-action-k0"]').exists()).toBe(false)
    expect(w.get('[data-testid="admin-golive-k1"]').text()).toContain('To do:')
  })

  it('folds away once everything is done', () => {
    const w = mount(GoLiveChecklist, { props: { checklist: checklist([true, true]) }, global: { stubs: STUBS } })
    const root = w.get('[data-testid="admin-golive"]')
    expect(root.attributes('open')).toBeUndefined()
    expect(root.attributes('data-state')).toBe('done')
    expect(w.get('[data-testid="admin-golive-heading"]').text()).toBe('Ready to go live: all 2 done')
  })
})
