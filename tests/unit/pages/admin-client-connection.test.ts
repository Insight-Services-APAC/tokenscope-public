// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import ClientConnection from '../../../app/pages/admin/policies/client-connection.vue'

vi.mock('../../../app/composables/useAdminAccess', () => ({ useAdminAccess: () => ({ isPlatform: ref(true) }) }))
afterEach(() => vi.unstubAllGlobals())

const STUBS = {
  UiPageHead: { template: '<div />' },
  UiFetchErrorBanner: { template: '<div />' },
  AdminPageSkeleton: { template: '<div />' },
  UiCard: { template: '<div><slot /></div>' },
  UiEyebrow: { template: '<div><slot /></div>' },
  UiCodeBlock: { template: '<pre />' },
  UiButton: { template: '<button type="button"><slot /></button>' },
}

async function mountPage(marketplace_ref: string | null, enabled_clients: string[]) {
  const policy = {
    configured: true, marketplace_source: 'acme/tokenscope', marketplace_ref, marketplace_name: 'tokenscope', claude_plugin: 'tokenscope',
    copilot_plugin: 'tokenscope-copilot', codex_plugin: 'tokenscope', enabled_clients, support_url: null, updated_at: null,
  }
  vi.stubGlobal('definePageMeta', () => {})
  vi.stubGlobal('useLazyFetch', (url: string) => ({ data: ref(url.includes('/admin/') ? policy : null), error: ref(null), refresh: vi.fn() }))
  const w = mount(ClientConnection, { global: { stubs: STUBS } })
  await flushPromises()
  return w
}
const NOTE = '[data-testid="admin-client-connection-ref-codex"]'

describe('Admin > Client connection, a fixed branch or tag', () => {
  it('says which release Codex needs, and stops once Codex is unticked or the branch is cleared', async () => {
    const w = await mountPage('v1.0.11', ['claude-code', 'codex'])
    expect(w.get(NOTE).text()).toContain('1.0.12 or later')
    expect(w.get('[data-testid="admin-client-connection-ref"]').attributes('aria-describedby')).toBe(w.get(NOTE).attributes('id'))
    await w.get('[data-testid="admin-client-connection-client-codex"]').setValue(false)
    expect(w.find(NOTE).exists()).toBe(false)
    await w.get('[data-testid="admin-client-connection-client-codex"]').setValue(true)
    expect(w.find(NOTE).exists()).toBe(true)
    await w.get('[data-testid="admin-client-connection-ref"]').setValue('')
    expect(w.find(NOTE).exists()).toBe(false)
  })

  it('says nothing about it when no branch or tag is fixed', async () => {
    expect((await mountPage(null, ['claude-code', 'codex'])).find(NOTE).exists()).toBe(false)
  })
})
