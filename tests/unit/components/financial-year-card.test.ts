// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { ref } from 'vue'
import Card from '../../../app/components/admin/FinancialYearCard.vue'

const STUBS = {
  UiCard: { template: '<div v-bind="$attrs"><slot /></div>' },
  UiEyebrow: { template: '<div><slot /></div>' },
  UiButton: { props: ['type', 'disabled'], template: '<button :type="type" :disabled="disabled" v-bind="$attrs"><slot /></button>' },
  UiFetchErrorBanner: { props: ['label'], template: '<div data-testid="fy-error">{{ label }}</div>' },
}

function mountCard(opts: { canEdit: boolean; data?: unknown; error?: unknown }) {
  const refresh = vi.fn(async () => {})
  vi.stubGlobal('useLazyFetch', () => ({ data: ref(opts.data ?? null), error: ref(opts.error ?? null), refresh }))
  const fetchMock = vi.fn(async () => ({}))
  vi.stubGlobal('$fetch', fetchMock)
  vi.stubGlobal('refreshNuxtData', vi.fn(async () => {}))
  const w = mount(Card, { props: { canEdit: opts.canEdit }, global: { stubs: STUBS } })
  return { w, fetchMock, refresh }
}

const SETTING = { start_month: 1, install_default_month: 1, built_in_default_month: 1, source: 'install-default' }

afterEach(() => vi.unstubAllGlobals())

describe('FinancialYearCard', () => {
  it('shows the month select, its twelve months and the muted line', async () => {
    const { w } = mountCard({ canEdit: true, data: SETTING })
    await flushPromises()
    const options = w.findAll('[data-testid="admin-financial-year-select"] option')
    expect(options).toHaveLength(12)
    expect(options[6]!.text()).toBe('July')
    expect(w.get('label').text()).toBe('Financial year starts in')
    expect(w.get('[data-testid="admin-financial-year-note"]').text()).toBe('Quarters and year to date follow this everywhere. Days stay UTC.')
  })

  it('saves the chosen month once it differs, and refreshes the clock', async () => {
    const { w, fetchMock } = mountCard({ canEdit: true, data: SETTING })
    const save = w.get('[data-testid="admin-financial-year-save"]')
    expect(save.attributes('disabled')).toBeDefined()
    await w.get('[data-testid="admin-financial-year-select"]').setValue('7')
    expect(save.attributes('disabled')).toBeUndefined()
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/admin/settings/financial-year', { method: 'PUT', body: { start_month: 7 } })
    expect(w.find('[data-testid="admin-financial-year-saved"]').exists()).toBe(true)
  })

  it('shows a refused save in an alert', async () => {
    const { w, fetchMock } = mountCard({ canEdit: true, data: SETTING })
    fetchMock.mockRejectedValueOnce({ data: { data: { detail: 'Not allowed' } } })
    await w.get('[data-testid="admin-financial-year-select"]').setValue('4')
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(w.get('[role="alert"]').text()).toBe('Not allowed')
  })

  it('is read only for someone who cannot change it, and says why', () => {
    const { w } = mountCard({ canEdit: false, data: { ...SETTING, start_month: 7, source: 'admin' } })
    expect(w.get('[data-testid="admin-financial-year-select"]').attributes('disabled')).toBeDefined()
    expect(w.find('[data-testid="admin-financial-year-save"]').exists()).toBe(false)
    expect(w.text()).toContain('Only an Admin of all regions can change it.')
  })

  it('shows the load error instead of the card when the setting cannot be read', () => {
    const { w } = mountCard({ canEdit: true, error: new Error('x') })
    expect(w.find('[data-testid="fy-error"]').text()).toBe('the financial year setting')
  })
})
