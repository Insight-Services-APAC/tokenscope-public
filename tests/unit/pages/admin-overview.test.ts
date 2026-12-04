// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ref, type Ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import AdminOverview from '../../../app/pages/admin/index.vue'
import type { AdminOverview as Overview } from '../../../shared/admin/overview'

const STUBS = {
  UiPageHead: { props: ['title', 'sub', 'eyebrow'], template: '<h1 data-testid="head">{{ title }}</h1>' },
  UiFetchErrorBanner: {
    props: ['error', 'label'],
    emits: ['retry'],
    template: '<div v-if="error" data-testid="fetch-error-banner">{{ label }}<button data-testid="fetch-error-retry" @click="$emit(\'retry\')" /></div>',
  },
  NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
}

const base: Overview = {
  checkedAt: '2026-11-25T10:00:00.000Z',
  scope: { kind: 'region', regionId: '9a1e0000-0000-4000-8000-000000000001', name: 'APAC' },
  needs: [],
  flow: {
    flowing: true,
    usageLastSeen: '2026-11-25T09:56:00.000Z',
    providers: [{ provider: 'anthropic', label: 'Anthropic', lastGoodRead: '2026-11-25T09:48:00.000Z', sourcesExpected: 2, sourcesPulled: 2, newestPull: '2026-11-25T09:50:00.000Z' }],
    settledThrough: '2026-11-24',
  },
  facts: { teammates: 126, usingAiThisMonth: 94, spendThisMonthUsd: 18400, month: '2026-11', through: '2026-11-24' },
}

let data: Ref<Overview | null>
let error: Ref<unknown>
const refresh = vi.fn(async () => {})
const requested: string[] = []

beforeEach(() => {
  data = ref(base)
  error = ref(null)
  requested.length = 0
  vi.stubGlobal('definePageMeta', () => {})
  vi.stubGlobal('useSession', () => ({ session: ref({ role: 'admin', regionId: base.scope.regionId, displayName: 'Ada' }) }))
  vi.stubGlobal('useLazyFetch', (url: string) => {
    requested.push(url)
    return { data, error, refresh, status: ref('success') }
  })
  vi.stubGlobal('refreshNuxtData', vi.fn(async () => {}))
})
afterEach(() => {
  vi.unstubAllGlobals()
})

const mountIt = () => mount(AdminOverview, { global: { stubs: STUBS } })

describe('Admin Overview (issue 836)', () => {
  it('reads the whole page from ONE server read', async () => {
    mountIt()
    await flushPromises()
    expect(requested).toEqual(['/api/v1/admin/overview'])
  })

  it('with nothing to do says so, with the time it was checked', async () => {
    const w = mountIt()
    await flushPromises()
    expect(w.get('[data-testid="admin-needs-none"]').text()).toMatch(/^Nothing needs you\. Checked /)
  })

  it('lists each need as a row with its one action', async () => {
    data.value = {
      ...base,
      needs: [
        { key: 'admin-providers', label: '1 provider check needs attention', detail: 'GitHub coverage not checked', count: 1, action: { label: 'Open', to: '/admin/reconciliation?tab=providers' } },
        { key: 'org-setup', label: '27 placement decisions open', detail: 'People who do not report up', count: 27, action: { label: 'Decide', to: '/admin/org-setup' } },
      ],
    }
    const w = mountIt()
    await flushPromises()
    expect(w.find('[data-testid="admin-needs-none"]').exists()).toBe(false)
    expect(w.get('[data-testid="admin-need-admin-providers"]').text()).toContain('GitHub coverage not checked')
    expect(w.get('[data-testid="admin-need-action-admin-providers"]').attributes('href')).toBe('/admin/reconciliation?tab=providers')
    expect(w.get('[data-testid="admin-need-action-org-setup"]').text()).toBe('Decide')
  })

  it('shows the finance code count with a link to the units to fix, and nothing when the server sends none', async () => {
    data.value = {
      ...base,
      needs: [
        { key: 'finance-code', label: '3 Business Units have no finance code', detail: null, count: 3, action: { label: 'Open', to: `/admin/regions/${base.scope.regionId}` } },
      ],
    }
    const w = mountIt()
    await flushPromises()
    expect(w.get('[data-testid="admin-need-finance-code"]').text()).toContain('3 Business Units have no finance code')
    expect(w.get('[data-testid="admin-need-action-finance-code"]').attributes('href')).toBe(`/admin/regions/${base.scope.regionId}`)
    data.value = base
    const none = mountIt()
    await flushPromises()
    expect(none.find('[data-testid="admin-need-finance-code"]').exists()).toBe(false)
  })

  it('says whether the data is flowing, from the server time', async () => {
    const w = mountIt()
    await flushPromises()
    expect(w.get('[data-testid="admin-flow-verdict"]').text()).toBe('yes')
    expect(w.get('[data-testid="admin-flow-usage"]').text()).toContain('4 min ago')
    expect(w.get('[data-testid="admin-flow-provider-anthropic"]').text()).toContain('12 min ago')
    expect(w.get('[data-testid="admin-flow-settled"]').text()).toContain('24 Nov (UTC)')
  })

  it('every figure below is in the one scope the title names', async () => {
    const w = mountIt()
    await flushPromises()
    expect(w.get('[data-testid="head"]').text()).toBe('Overview · APAC')
    expect(w.get('[data-testid="admin-stat-teammates"]').text()).toContain('126')
    expect(w.get('[data-testid="admin-stat-spend"]').text()).toContain('$18,400.00')
    expect(w.get('[data-testid="admin-stat-using"]').text()).toContain('up to 24 Nov')
    expect(w.text()).not.toContain('Postgres')
    expect(w.text()).not.toContain('Audit events')
  })

  it('on the first of the month, before a day is complete, shows no spend rather than a zero', async () => {
    data.value = { ...base, facts: { ...base.facts, through: null, usingAiThisMonth: 0, spendThisMonthUsd: 0 } }
    const w = mountIt()
    await flushPromises()
    expect(w.get('[data-testid="admin-stat-spend"]').text()).toContain('-')
    expect(w.text()).toContain('No day of this month is complete yet.')
  })

  it('a failed read shows the error with a Retry that reads again and refreshes the sidebar counts', async () => {
    data.value = null
    error.value = new Error('boom')
    const w = mountIt()
    await flushPromises()
    await w.get('[data-testid="fetch-error-retry"]').trigger('click')
    expect(refresh).toHaveBeenCalled()
  })
})
