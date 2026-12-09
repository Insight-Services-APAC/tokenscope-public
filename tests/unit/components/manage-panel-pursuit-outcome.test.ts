// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import ManagePanel from '../../../app/components/projects/ManagePanel.vue'

const PROJECT = '9a1e0000-0000-4000-8000-0000000000a1'

function mountPanel(over: { projectType?: string; pursuitOutcome?: string | null; fetch?: ReturnType<typeof vi.fn> } = {}) {
  const fetchMock = over.fetch ?? vi.fn().mockResolvedValue({})
  vi.stubGlobal('$fetch', fetchMock)
  vi.stubGlobal('useFetch', () => ({ data: ref({ members: [] }), refresh: vi.fn() }))
  vi.stubGlobal('useDebouncedSearch', () => ({ run: vi.fn(), cancel: vi.fn(), pending: ref(false) }))
  vi.stubGlobal('apiErrorDetail', (_e: unknown, f: string) => f)
  const w = mount(ManagePanel, {
    props: {
      projectId: PROJECT,
      projectCode: 'P-1',
      endDate: null,
      ended: false,
      projectType: over.projectType,
      pursuitOutcome: over.pursuitOutcome ?? null,
      budgetAllocationId: 'a1',
      todayUtc: '2026-12-03',
      pendingRequests: [],
      requestsState: 'ready' as const,
    },
    global: {
      stubs: {
        UiTabs: true,
        UiBadge: true,
        ProjectStatement: true,
        NuxtLink: { template: '<a><slot /></a>' },
        UiButton: { props: ['disabled'], template: '<button :disabled="disabled"><slot /></button>' },
      },
      mocks: { fmtUsd: (v: string) => `$${v}` },
    },
  })
  return { w, fetchMock }
}

afterEach(() => vi.unstubAllGlobals())

describe('ManagePanel pursuit outcome on a converted project', () => {
  it('shows a kept outcome read-only with a Clear button, and no strip', async () => {
    const { w, fetchMock } = mountPanel({ projectType: 'billable', pursuitOutcome: 'won' })
    expect(w.find('[data-testid="manage-pursuit-outcome"]').exists()).toBe(false)
    expect(w.get('[data-testid="manage-outcome-readonly-value"]').text()).toBe('Won')
    await w.get('[data-testid="manage-outcome-clear"]').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/projects/' + PROJECT + '/pursuit-outcome', { method: 'PATCH', body: { pursuit_outcome: null } })
  })
})

describe('ManagePanel pursuit outcome', () => {
  it.each(['billable', 'internal', undefined])('asks nothing on a %s project', (projectType) => {
    const { w } = mountPanel({ projectType })
    expect(w.find('[data-testid="manage-pursuit-outcome"]').exists()).toBe(false)
  })

  it('asks "How did this pursuit end?" with the four choices and the muted line, on a pursuit', () => {
    const { w } = mountPanel({ projectType: 'pursuit' })
    const box = w.get('[data-testid="manage-pursuit-outcome"]')
    expect(box.text()).toContain('How did this pursuit end?')
    expect(box.findAll('input[type="radio"]').map((i) => i.attributes('data-testid'))).toEqual([
      'manage-outcome-won',
      'manage-outcome-lost',
      'manage-outcome-withdrawn',
      'manage-outcome-not-decided',
    ])
    expect(box.text()).toContain('Won')
    expect(box.text()).toContain('Not decided yet')
    expect(w.get('[data-testid="manage-outcome-note"]').text()).toBe('Asked only for pursuit projects. It can be set or changed later from Manage.')
  })

  it('shows the saved outcome selected, and a manager changes it at any time', async () => {
    const { w, fetchMock } = mountPanel({ projectType: 'pursuit', pursuitOutcome: 'lost' })
    expect((w.get('[data-testid="manage-outcome-lost"]').element as HTMLInputElement).checked).toBe(true)
    expect(w.get('[data-testid="manage-outcome-save"]').attributes('disabled')).toBeDefined()
    await w.get('[data-testid="manage-outcome-won"]').setValue(true)
    await w.get('[data-testid="manage-outcome-save"]').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith(`/api/v1/projects/${PROJECT}/pursuit-outcome`, { method: 'PATCH', body: { pursuit_outcome: 'won' } })
    expect(w.emitted('changed')).toBeTruthy()
  })

  it('clears an outcome', async () => {
    const { w, fetchMock } = mountPanel({ projectType: 'pursuit', pursuitOutcome: 'won' })
    await w.get('[data-testid="manage-outcome-clear"]').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith(`/api/v1/projects/${PROJECT}/pursuit-outcome`, { method: 'PATCH', body: { pursuit_outcome: null } })
  })

  it('ends the project without an outcome: only the end date is sent', async () => {
    const { w, fetchMock } = mountPanel({ projectType: 'pursuit' })
    await w.get('[data-testid="manage-end-input"]').setValue('2026-12-31')
    await w.get('[data-testid="manage-end-save"]').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]![0]).toBe(`/api/v1/projects/${PROJECT}/timeline`)
  })

  it('sends the outcome chosen while ending, after the end date is saved', async () => {
    const { w, fetchMock } = mountPanel({ projectType: 'pursuit' })
    await w.get('[data-testid="manage-outcome-withdrawn"]').setValue(true)
    await w.get('[data-testid="manage-end-input"]').setValue('2026-12-31')
    await w.get('[data-testid="manage-end-save"]').trigger('click')
    await flushPromises()
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      `/api/v1/projects/${PROJECT}/timeline`,
      `/api/v1/projects/${PROJECT}/pursuit-outcome`,
    ])
    expect(fetchMock.mock.calls[1]![1]).toEqual({ method: 'PATCH', body: { pursuit_outcome: 'withdrawn' } })
  })

  it('keeps the end when the outcome fails, and says only the outcome was not saved', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(Object.assign(new Error('x'), { statusCode: 400, data: { status: 400 } }))
    const { w } = mountPanel({ projectType: 'pursuit', fetch: fetchMock })
    await w.get('[data-testid="manage-outcome-won"]').setValue(true)
    await w.get('[data-testid="manage-end-input"]').setValue('2026-12-31')
    await w.get('[data-testid="manage-end-save"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="manage-end-error"]').exists()).toBe(false)
    expect(w.find('[data-testid="manage-outcome-error"]').exists()).toBe(true)
  })
})
