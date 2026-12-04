// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import ProjectOutlook from '../../../app/components/projects/ProjectOutlook.vue'
import { buildOutlook, resolveOutlookFrame } from '../../../server/projects/outlook'
import type { BudgetRequestRow } from '../../../shared/schemas/project-budget'
import type { ProjectOutlookResponse } from '../../../shared/schemas/project-outlook'

const PID = '9a1e0000-0000-4000-8000-000000000001'

const row = (id: string): BudgetRequestRow => ({
  id,
  project_id: PID,
  requester_teammate_id: '9a1e0000-0000-4000-8000-000000000002',
  requester_display_name: 'Priya Nair',
  requester_email: 'priya@x.test',
  amount_usd: '400.00',
  reason: 'Claude Code for the cutover week',
  status: 'pending',
  approved_amount_usd: null,
  decided_by_display_name: null,
  decided_at: null,
  decision_note: null,
  created_at: '2026-08-01T00:00:00Z',
})

function outlook(pending: BudgetRequestRow[] | null, over: { ended?: boolean; budget?: number } = {}): ProjectOutlookResponse {
  const facts = { createdDay: '2026-07-01', endDay: '2026-07-31', firstSpendDay: null, ended: over.ended ?? false }
  return buildOutlook({
    project: { id: PID, code: 'ATLAS', display_name: 'Atlas migration' },
    facts,
    frame: resolveOutlookFrame(facts, '2026-07-11'),
    today: '2026-07-11',
    settledThrough: '2026-07-10',
    reads: {
      daily: new Map([['2026-07-02', 400]]),
      budgetUsd: over.budget ?? 1000,
      kinds: [{ activity: null, costUsd: 400 }],
      tools: [{ tool: 'claude-code', basis: 'own-tag', costUsd: 400 }],
      dollarsIncomplete: null,
    },
    pending,
  })
}

const STUBS = {
  UiCard: { template: '<div><slot /></div>' },
  UiEyebrow: { template: '<div><slot /></div>' },
  UiWarning: { template: '<div role="alert"><slot /></div>' },
  UiButton: { emits: ['click'], template: '<button v-bind="$attrs" @click="$emit(\'click\')"><slot /></button>' },
}

const mountIt = (o: ProjectOutlookResponse | null, state: 'loading' | 'error' | 'ready' = 'ready') =>
  mount(ProjectOutlook, { props: { outlook: o, state }, global: { stubs: STUBS } })

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('ProjectOutlook', () => {
  it('shows the server sentence unchanged, the chart label and a table alternative', () => {
    const o = outlook(null)
    const w = mountIt(o)
    expect(w.find('[data-testid="outlook-sentence"]').text()).toBe(o.sentence)
    expect(w.find('svg[role="img"]').attributes('aria-label')).toBe(o.chart.aria_label)
    expect(w.find('[data-testid="outlook-chart-table"] table').exists()).toBe(true)
    expect(w.find('[data-testid="outlook-forecast"]').exists()).toBe(true)
    expect(w.find('[data-testid="outlook-pace"]').exists()).toBe(true)
  })

  it('draws no budget or pace line when the project has no budget', () => {
    const w = mountIt(outlook(null, { budget: 0 }))
    expect(w.find('[data-testid="outlook-budget-line"]').exists()).toBe(false)
    expect(w.find('[data-testid="outlook-pace"]').exists()).toBe(false)
  })

  it('lists spend with no kind of work as its own row', () => {
    const w = mountIt(outlook(null))
    expect(w.find('[data-testid="outlook-kind-none"]').text()).toContain('Kind of work not given')
    expect(w.find('[data-testid="outlook-tool-claude-code"]').text()).toContain('tagged by session')
  })

  it('has loading and error states, and the error offers a retry', async () => {
    expect(mountIt(null, 'loading').find('[data-testid="outlook-loading"]').exists()).toBe(true)
    const w = mountIt(null, 'error')
    expect(w.find('[data-testid="outlook-error"]').text()).toContain('Could not load the budget outlook')
    await w.find('[data-testid="outlook-retry"]').trigger('click')
    expect(w.emitted('retry')).toHaveLength(1)
  })

  it('shows the requests card only to a viewer who may decide, with the leaves line', () => {
    expect(mountIt(outlook(null)).find('[data-testid="outlook-requests-card"]').exists()).toBe(false)
    expect(mountIt(outlook(null)).find('[data-testid="outlook-requests-none"]').exists()).toBe(false)
    expect(mountIt(outlook([])).find('[data-testid="outlook-requests-none"]').exists()).toBe(true)
    const w = mountIt(outlook([row('r1')]))
    expect(w.find('[data-testid="outlook-requests-card"]').text()).toContain('Priya Nair')
    expect(w.find('[data-testid="outlook-leaves"]').text()).toBe('Approving the request as asked adds $400 and leaves $1,000 to spend to the end.')
  })

  it('approves through the existing route and asks the page to reload', async () => {
    const post = vi.fn(async () => ({}))
    vi.stubGlobal('$fetch', post)
    const w = mountIt(outlook([row('r1')]))
    await w.find('[data-testid="outlook-approve-r1"]').trigger('click')
    await flushPromises()
    expect(post).toHaveBeenCalledWith(`/api/v1/projects/${PID}/budget-requests/r1/approve`, {
      method: 'POST',
      body: { acknowledged_warning: undefined },
    })
    expect(w.emitted('changed')).toHaveLength(1)
  })

  it('declines only with a note, through the existing route', async () => {
    const post = vi.fn(async () => ({}))
    vi.stubGlobal('$fetch', post)
    const w = mountIt(outlook([row('r1')]))
    await w.find('[data-testid="outlook-decline-r1"]').trigger('click')
    expect(w.find('[data-testid="outlook-decline-send-r1"]').attributes('disabled')).toBeDefined()
    await w.find('[data-testid="outlook-decline-note-r1"]').setValue('Not this month')
    await w.find('[data-testid="outlook-decline-send-r1"]').trigger('click')
    await flushPromises()
    expect(post).toHaveBeenCalledWith(`/api/v1/projects/${PID}/budget-requests/r1/reject`, {
      method: 'POST',
      body: { note: 'Not this month' },
    })
    expect(w.emitted('changed')).toHaveLength(1)
  })

  it('shows a warning from the server and approves only on the second press', async () => {
    const post = vi
      .fn()
      .mockRejectedValueOnce({ data: { data: { warning: 'This top-up is $400. Check the amount.' } } })
      .mockResolvedValueOnce({})
    vi.stubGlobal('$fetch', post)
    const w = mountIt(outlook([row('r1')]))
    await w.find('[data-testid="outlook-approve-r1"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="outlook-request-warning-r1"]').text()).toContain('Check the amount')
    expect(w.emitted('changed')).toBeUndefined()
    await w.find('[data-testid="outlook-approve-r1"]').trigger('click')
    await flushPromises()
    expect(post).toHaveBeenLastCalledWith(expect.any(String), {
      method: 'POST',
      body: { acknowledged_warning: 'This top-up is $400. Check the amount.' },
    })
    expect(w.emitted('changed')).toHaveLength(1)
  })

  it('offers no approve on an ended project', () => {
    const w = mountIt(outlook([row('r1')], { ended: true }))
    expect(w.find('[data-testid="outlook-approve-r1"]').attributes('disabled')).toBeDefined()
    expect(w.find('[data-testid="outlook-leaves"]').exists()).toBe(false)
  })
})
