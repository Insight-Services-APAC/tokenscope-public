// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import SystemPage from '../../../app/pages/admin/system.vue'
import { stubServerClock } from '../../helpers/server-clock'


const FULL_SHA = 'abcdef0123456789abcdef0123456789abcdef01'
const REGION_ID = '9a1e0000-0000-4000-8000-000000000001'
const settings = (over: Record<string, unknown> = {}) => ({
  auth: { devMode: false, allowPersonaOverride: false, bootstrapAdminConfigured: true, deployEnv: 'dev', demoCapable: true },
  build: { commitSha: FULL_SHA },
  sessionStore: { driver: 'pg-kv', durable: true, reachable: true, error: null, sessions: 3, probes: 1, newestSessionAt: null },
  entra: { tenantId: '9a1e0000-0000-4000-8000-0000000000aa', clientId: '9a1e0000-0000-4000-8000-0000000000bb', signInCredentialSet: true, redirectUri: 'https://example.invalid/cb' },
  features: {},
  region: { id: REGION_ID, code: 'apac', displayName: 'Asia Pacific' },
  nodeEnv: 'production',
  ...over,
})

const STUBS = {
  UiPageHead: { props: ['title', 'sub', 'eyebrow'], template: '<h1>{{ title }}</h1>' },
  UiCard: { template: '<div><slot /></div>' },
  UiEyebrow: { template: '<span><slot /></span>' },
  UiBadge: { template: '<span><slot /></span>' },
  UiFetchErrorBanner: { props: ['error', 'label'], template: '<div v-if="error" />' },
  AdminPageSkeleton: { template: '<div />' },
  AdminMailStatusLine: { template: '<span>Mail: configured.</span>' },
  AdminEmailSettingsCard: { template: '<section data-testid="stub-email-card" />' },
  AdminSecretsCard: { template: '<section data-testid="stub-secrets-card" />' },
  NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
}

function mountWith(s: unknown, role = 'platform-admin') {
  vi.stubGlobal('definePageMeta', () => {})
  stubServerClock('2026-11-11T10:00:00Z')
  vi.stubGlobal('useSession', () => ({ session: ref({ role }) }))
  vi.stubGlobal('useFetch', () => ({ data: ref<unknown>(null), error: ref(null), refresh: async () => {} }))
  vi.stubGlobal('useLazyFetch', (url: string | (() => string)) => {
    const u = typeof url === 'function' ? url() : url
    const data =
      u === '/api/v1/admin/settings' ? s
      : u === '/api/v1/meta/build' ? { version: '1.0.9' }
      : u === '/api/v1/admin/diagnostics' ? { postgres: { reachable: true } }
      : u.startsWith('/api/v1/admin/audit') ? { total: 12 }
      : null
    return { data: ref<unknown>(data), error: ref(null), refresh: async () => {} }
  })
  return mount(SystemPage, { global: { stubs: STUBS } })
}

afterEach(() => vi.unstubAllGlobals())

describe('System page, first screen (#841)', () => {
  it('reads as words: version, region name, sign-in, sessions, database, audit', async () => {
    const w = mountWith(settings())
    await flushPromises()
    const first = w.get('[data-testid="system-about"]').text()
    expect(first).toContain('1.0.9')
    expect(first).toContain('Asia Pacific')
    expect(first).toContain('Microsoft Entra, 1 tenant')
    expect(first).toContain('sign-ins survive deploys')
    expect(first).toContain('Reachable')
    expect(first).toContain('12')
  })

  it('shows no env var name, uuid, full hash or driver anywhere outside the fold', async () => {
    const w = mountWith(settings())
    await flushPromises()
    const text = w.text()
    expect(text).not.toMatch(/NODE_ENV|GIT_COMMIT_SHA|pg-kv|kv_store/)
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)
    expect(text).not.toMatch(/\b[0-9a-f]{40}\b/)
    expect(w.find('[data-testid="system-support-body"]').exists()).toBe(false)
  })

  it('For support holds the details once opened', async () => {
    const w = mountWith(settings())
    await flushPromises()
    await w.get('[data-testid="system-support-toggle"]').trigger('click')
    const fold = w.get('[data-testid="system-support-body"]').text()
    expect(fold).toContain('NODE_ENV')
    expect(fold).toContain('GIT_COMMIT_SHA')
    expect(fold).toContain('pg-kv')
    expect(fold).toContain(FULL_SHA)
    expect(fold).toContain(REGION_ID)
    expect(w.get('[data-testid="admin-settings-build"]').text()).toContain('abcdef0')
  })

  it('no tenant says what to do next, not the old line', async () => {
    const w = mountWith(settings({ entra: { tenantId: '', clientId: '', signInCredentialSet: false, redirectUri: '' }, auth: { devMode: false, allowPersonaOverride: false, bootstrapAdminConfigured: false, deployEnv: 'dev', demoCapable: false } }))
    await flushPromises()
    const t = w.get('[data-testid="system-fact-signin"]').text()
    expect(t).toContain('Not set up')
    expect(t).toContain('Ask whoever deploys')
    expect(w.text()).not.toContain('Not set in this deployment')
  })

  it('in-memory sessions are said plainly', async () => {
    const w = mountWith(settings({ sessionStore: { driver: 'memory', durable: false, reachable: true, error: null, sessions: 0, probes: 0, newestSessionAt: null } }))
    await flushPromises()
    expect(w.get('[data-testid="system-fact-sessions"]').text()).toContain('every deploy signs everyone out')
    expect(w.get('[data-testid="system-about"]').text()).not.toMatch(/driver|kv_store/i)
  })

  it('a region admin sees the facts and the links but not the settings cards', async () => {
    const w = mountWith(settings(), 'admin')
    await flushPromises()
    expect(w.find('[data-testid="system-about"]').exists()).toBe(true)
    expect(w.find('[data-testid="stub-email-card"]').exists()).toBe(false)
    expect(w.find('[data-testid="stub-secrets-card"]').exists()).toBe(false)
  })

  it('a platform admin sees the Settings cards under the Settings section', async () => {
    const w = mountWith(settings())
    await flushPromises()
    const section = w.get('[data-testid="system-settings"]')
    expect(section.find('[data-testid="stub-email-card"]').exists()).toBe(true)
    expect(section.find('[data-testid="stub-secrets-card"]').exists()).toBe(true)
    expect(section.get('[data-testid="system-settings-intro"]').text()).toContain('nothing is sent')
  })
})
