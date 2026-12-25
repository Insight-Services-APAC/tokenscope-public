// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, ref, type Ref } from 'vue'
import { mount, type VueWrapper } from '@vue/test-utils'
import AppHeader from '../../../app/components/nav/AppHeader.vue'

const read = ref<string | undefined>(undefined)
vi.mock('../../../app/composables/useAlertCounts', () => ({ useAlertCounts: () => ({ feedbackRead: read }) }))

const session = ref<Record<string, unknown> | null>(null)
const state = new Map<string, Ref<unknown>>()
let wrapper: VueWrapper | undefined

beforeEach(() => {
  read.value = undefined
  session.value = { role: 'developer', email: 'ava.lindqvist@example.com' }
  state.clear()
  vi.stubGlobal('useState', (key: string, init: () => unknown) => {
    if (!state.has(key)) state.set(key, ref(init()))
    return state.get(key)
  })
  vi.stubGlobal('useRoute', () => ({ path: '/', query: {}, hash: '', fullPath: '/' }))
  vi.stubGlobal('useRouter', () => ({ replace: vi.fn(), push: vi.fn() }))
  vi.stubGlobal('useSession', () => ({ session, devLogin: vi.fn(), logout: vi.fn(), stopImpersonating: vi.fn() }))
  vi.stubGlobal('useDemoFeatures', () => ({ demoCapable: ref(false) }))
  vi.stubGlobal('useAlertCounts', () => ({ countOf: () => 0, refresh: vi.fn() }))
  vi.stubGlobal('useInboxUnread', () => ({ unread: ref(0), refresh: vi.fn() }))
  vi.stubGlobal('$fetch', vi.fn(async () => ({})))
  vi.stubGlobal('useLazyFetch', () => ({ data: ref({ items: [], total: 0 }), error: ref(null), status: ref('success'), refresh: vi.fn() }))
})
afterEach(() => {
  wrapper?.unmount()
  vi.unstubAllGlobals()
})

const header = () => mount(AppHeader, { global: { stubs: { NuxtLink: { template: '<a><slot /></a>' }, AlertsCountBadge: true, SortMyWorkHost: true } } })
const button = () => wrapper!.find('[data-testid="header-feedback"]')

describe('the Feedback button', () => {
  it('shows when the counts say so, stays while they are read again, and goes on none', async () => {
    wrapper = header()
    expect(button().exists()).toBe(false)
    read.value = 'send'
    await nextTick()
    expect(button().exists()).toBe(true)
    read.value = undefined
    await nextTick()
    expect(button().exists()).toBe(true)
    read.value = 'none'
    await nextTick()
    expect(button().exists()).toBe(false)
  })

  it('is also the first line of the person’s menu', async () => {
    read.value = 'read'
    wrapper = header()
    await wrapper.find('[data-testid="role-badge"]').trigger('click')
    expect(wrapper.find('[data-testid="user-menu"] [role="menuitem"]').attributes('data-testid')).toBe('menu-feedback')
  })

  it('is not there while acting as somebody else', async () => {
    session.value = { role: 'developer', email: 'priya.iyer@example.com', impersonatorEmail: 'lena.park@example.com' }
    read.value = 'send'
    wrapper = header()
    expect(button().exists()).toBe(false)
    await wrapper.find('[data-testid="role-badge"]').trigger('click')
    expect(wrapper.find('[data-testid="menu-feedback"]').exists()).toBe(false)
  })
})
