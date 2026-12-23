// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { computed, ref } from 'vue'
import Page from '../../../app/pages/admin/policies/detection-thresholds.vue'
import BaseAllowanceCard from '../../../app/components/admin/BaseAllowanceCard.vue'
import { BASE_ALLOWANCE_SETTING, BASE_ALLOWANCE_SOFT_NOTE, type BaseAllowanceReading } from '../../../shared/usage/base-allowance'

const access = { platform: true }

vi.mock('../../../app/composables/useAdminAccess', async () => {
  const { computed } = await import('vue')
  return {
    useAdminAccess: () => ({
      isAdmin: computed(() => true),
      isOrgWide: computed(() => true),
      isPlatform: computed(() => access.platform),
      regionId: computed(() => null),
    }),
  }
})
vi.mock('../../../app/composables/useUnsavedChangesGuard', () => ({ useUnsavedChangesGuard: () => {} }))
vi.mock('../../../app/composables/useViewerZone', async () => {
  const { ref } = await import('vue')
  return { useViewerZone: () => ({ timeZone: ref('UTC') }) }
})

const STUBS = {
  UiCard: { template: '<div v-bind="$attrs"><slot /></div>' },
  UiEyebrow: { template: '<div><slot /></div>' },
  UiButton: { props: ['type', 'disabled'], template: '<button :type="type" :disabled="disabled" v-bind="$attrs"><slot /></button>' },
  UiPageHead: true,
  UiFetchErrorBanner: true,
  AdminPageSkeleton: true,
  AdminGovernanceDialsSection: { template: '<div data-testid="dials" />' },
  AdminBaseAllowanceCard: BaseAllowanceCard,
  AdminFinancialYearCard: true,
}

function reading(over: Partial<BaseAllowanceReading> = {}): BaseAllowanceReading {
  return { value_usd: 50, setting: BASE_ALLOWANCE_SETTING, default_usd: 50, built_in_usd: 100, from_setting: true, saved_at: null, ...over }
}

function mountWith(governance: unknown) {
  vi.stubGlobal('definePageMeta', () => {})
  vi.stubGlobal('computed', computed)
  vi.stubGlobal('useLazyFetch', (url: string) => ({
    data: ref(url === '/api/v1/admin/governance-settings' ? governance : null),
    error: ref(null),
    refresh: vi.fn(),
  }))
  return mount(Page, { global: { stubs: STUBS } })
}

afterEach(() => {
  access.platform = true
  vi.unstubAllGlobals()
})

describe('Thresholds: the base allowance', () => {
  it('lets an Admin of all regions edit it, and says where the default comes from', async () => {
    const w = mountWith({ base_allowance: reading() })
    await flushPromises()
    expect((w.get('[data-testid="base-allowance-input"]').element as HTMLInputElement).value).toBe('50.00')
    const note = w.get('[data-testid="base-allowance-setting"]').text()
    expect(note).toContain('NUXT_BASE_ALLOWANCE_USD')
    expect(note).toContain('no restart')
    expect(note).toContain(BASE_ALLOWANCE_SOFT_NOTE)
    expect(w.find('[data-testid="base-allowance-reset"]').exists()).toBe(false)
    expect(w.find('[data-testid="dials"]').exists()).toBe(true)
  })

  it('shows a region admin the figure read-only and says who can change it', async () => {
    access.platform = false
    const w = mountWith({ base_allowance: reading({ value_usd: 75, saved_at: '2026-12-03T01:00:00.000Z' }) })
    await flushPromises()
    expect(w.find('[data-testid="base-allowance-input"]').exists()).toBe(false)
    expect(w.get('[data-testid="base-allowance-value"]').text()).toBe('$75.00')
    expect(w.get('[data-testid="base-allowance-setting"]').text()).toContain('Only an Admin of all regions can change it.')
  })

  it('names the built-in figure when the installation sets none', async () => {
    const w = mountWith({ base_allowance: reading({ value_usd: 100, default_usd: 100, from_setting: false }) })
    await flushPromises()
    const note = w.get('[data-testid="base-allowance-setting"]').text()
    expect(note).toContain('the built-in figure')
    expect(note).not.toContain('NUXT_BASE_ALLOWANCE_USD')
  })

  it('saves a new figure, then offers the way back to the default', async () => {
    const saved = reading({ value_usd: 150, saved_at: '2026-12-03T01:00:00.000Z' })
    const fetch = vi.fn().mockResolvedValue({ base_allowance: saved })
    const w = mountWith({ base_allowance: reading() })
    vi.stubGlobal('$fetch', fetch)
    await flushPromises()
    expect(w.get('[data-testid="base-allowance-save"]').attributes('disabled')).toBeDefined()
    await w.get('[data-testid="base-allowance-input"]').setValue('150')
    await w.get('[data-testid="base-allowance-form"]').trigger('submit')
    await flushPromises()
    expect(fetch).toHaveBeenCalledWith('/api/v1/admin/base-allowance', { method: 'PUT', body: { value_usd: 150 } })
    expect(w.get('[data-testid="base-allowance-setting"]').text()).toContain('Saved by an admin on')
    await w.get('[data-testid="base-allowance-reset"]').trigger('click')
    await flushPromises()
    expect(fetch).toHaveBeenLastCalledWith('/api/v1/admin/base-allowance', { method: 'DELETE' })
  })

  it('refuses a figure it cannot save, before sending anything', async () => {
    const fetch = vi.fn()
    const w = mountWith({ base_allowance: reading() })
    vi.stubGlobal('$fetch', fetch)
    await flushPromises()
    await w.get('[data-testid="base-allowance-input"]').setValue('-5')
    expect(w.get('[data-testid="base-allowance-problem"]').text()).toBe('Use 0 or more.')
    await w.get('[data-testid="base-allowance-form"]').trigger('submit')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('reads a bare currency sign as no amount, and warns that $0 sends no inbox item', async () => {
    const fetch = vi.fn()
    const w = mountWith({ base_allowance: reading() })
    vi.stubGlobal('$fetch', fetch)
    await flushPromises()
    await w.get('[data-testid="base-allowance-input"]').setValue('$')
    expect(w.get('[data-testid="base-allowance-problem"]').text()).toBe('Enter an amount.')
    expect(w.find('[data-testid="base-allowance-zero"]').exists()).toBe(false)
    await w.get('[data-testid="base-allowance-form"]').trigger('submit')
    expect(fetch).not.toHaveBeenCalled()
    await w.get('[data-testid="base-allowance-input"]').setValue('0')
    expect(w.find('[data-testid="base-allowance-problem"]').exists()).toBe(false)
    expect(w.get('[data-testid="base-allowance-zero"]').text()).toContain('nobody is asked to place their usage')
  })

  it('leaves the card out, and keeps the dials, when the server sends none', async () => {
    const w = mountWith({})
    await flushPromises()
    expect(w.find('[data-testid="base-allowance-readout"]').exists()).toBe(false)
    expect(w.find('[data-testid="dials"]').exists()).toBe(true)
  })
})
