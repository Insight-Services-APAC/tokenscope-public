// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import SystemPage from '../../../app/pages/admin/system.vue'
import { stubServerClock } from '../../helpers/server-clock'

const SETTINGS = {
  auth: { devMode: false, allowPersonaOverride: false, bootstrapAdminConfigured: true, deployEnv: 'dev', demoCapable: false },
  build: { commitSha: 'abc1234' },
  sessionStore: { driver: 'postgres', durable: true, reachable: true, error: null, sessions: 1, probes: 0, newestSessionAt: null },
  entra: { tenantId: 't', clientId: 'c', signInCredentialSet: true, redirectUri: 'https://example.invalid/callback' },
  features: {},
  region: null,
  nodeEnv: 'production',
}

const card = (testid: string) =>
  defineComponent({
    inheritAttrs: true,
    setup(_, { expose }) {
      expose({ refresh: async () => {} })
      return () => h('section', { 'data-testid': testid })
    },
  })

const STUBS = {
  UiPageHead: { props: ['title', 'sub', 'eyebrow'], template: '<h1>{{ title }}</h1>' },
  UiCard: { template: '<div><slot /></div>' },
  UiEyebrow: { template: '<span><slot /></span>' },
  UiBadge: { template: '<span><slot /></span>' },
  UiFetchErrorBanner: { props: ['error', 'label'], template: '<div v-if="error" />' },
  AdminPageSkeleton: { template: '<div data-testid="admin-skeleton" />' },
  NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
}

function mountAs(role: string) {
  vi.stubGlobal('definePageMeta', () => {})
  stubServerClock('2026-11-11T10:00:00Z')
  vi.stubGlobal('useSession', () => ({ session: ref({ role }) }))
  const fetchStub = (url: string) => ({
    data: ref<unknown>(url === '/api/v1/admin/settings' ? SETTINGS : null),
    error: ref(null),
    refresh: async () => {},
  })
  vi.stubGlobal('useLazyFetch', fetchStub)
  vi.stubGlobal('useFetch', fetchStub)
  return mount(SystemPage, {
    global: {
      stubs: STUBS,
      components: { AdminEmailSettingsCard: card('stub-email-card'), AdminSecretsCard: card('stub-secrets-card') },
    },
  })
}

afterEach(() => vi.unstubAllGlobals())

describe('Admin, System: the alert email cards (issue 747)', () => {
  it('an admin (platform-admin) sees both cards and the link to them', async () => {
    const w = mountAs('platform-admin')
    await flushPromises()
    expect(w.find('[data-testid="stub-email-card"]').exists()).toBe(true)
    expect(w.find('[data-testid="stub-secrets-card"]').exists()).toBe(true)
    expect(w.find('#alert-email').exists()).toBe(true)
    const link = w.get('[data-testid="system-alert-email-link"] a')
    expect(link.attributes('href')).toBe('#alert-email')
    expect(link.text()).toBe('Alert email')
  })

  it('a region admin (role admin) sees neither the cards nor the link', async () => {
    const w = mountAs('admin')
    await flushPromises()
    expect(w.find('[data-testid="stub-email-card"]').exists()).toBe(false)
    expect(w.find('[data-testid="stub-secrets-card"]').exists()).toBe(false)
    expect(w.find('[data-testid="system-alert-email-link"]').exists()).toBe(false)
  })
})
