// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ref } from 'vue'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import SystemAccessPage from '../../../app/pages/admin/system-access.vue'
import ConfirmActionDialog from '../../../app/components/admin/ConfirmActionDialog.vue'
import AdminResultToast from '../../../app/components/admin/AdminResultToast.vue'
import UiButton from '../../../app/components/ui/Button.vue'
import type { SystemClientRow } from '#shared/system-access/types'

interface Call {
  url: string
  method: string
  body: unknown
}

const REGION_A = '9a1e0000-0000-4000-8000-00000000a001'
const CLIENT_1 = '9a1e0000-0000-4000-8000-00000000c001'
const PROJECT_1 = '9a1e0000-0000-4000-8000-00000000b001'
const CLIENT_2 = '9a1e0000-0000-4000-8000-00000000c002'

const row = (over: Partial<SystemClientRow>): SystemClientRow => ({
  id: CLIENT_1,
  name: 'Timesheet system',
  description: null,
  token_hint: 'a1b2',
  scope_kind: 'regions',
  regions: [{ id: REGION_A, code: 'APAC', display_name: 'Asia Pacific' }],
  projects: [],
  rate_limit_per_minute: 60,
  created_at: '2026-11-20T01:00:00.000Z',
  created_by_name: 'Pat Admin',
  revoked_at: null,
  last_used_at: null,
  ...over,
})

let clients: SystemClientRow[]
let calls: Call[]
let listError: unknown
const fetchMock = vi.fn()

const STUBS = {
  UiPageHead: { props: ['title', 'sub', 'eyebrow'], template: '<div><h1>{{ title }}</h1><p>{{ sub }}</p></div>' },
  UiCard: { template: '<div><slot /></div>' },
  UiButton,
  UiBadge: { template: '<span><slot /></span>' },
  UiEmptyState: { props: ['headline', 'sub'], template: '<div>{{ headline }} {{ sub }}</div>' },
  UiAuxFetchError: { props: ['error'], template: '<div v-if="error" data-testid="aux-error" />' },
  UiFetchErrorBanner: { props: ['error'], template: '<div v-if="error" data-testid="fetch-error-banner" />' },
  AdminPageSkeleton: { template: '<div data-testid="admin-skeleton" />' },
  AdminResultToast,
  ConfirmActionDialog,
}

function stubGlobals(role = 'platform-admin') {
  vi.stubGlobal('definePageMeta', () => {})
  vi.stubGlobal('useSession', () => ({ session: ref({ role }) }))
  vi.stubGlobal('$fetch', fetchMock)
  vi.stubGlobal('useLazyFetch', (url: string) => {
    const regions = { regions: [{ id: REGION_A, code: 'APAC', display_name: 'Asia Pacific' }] }
    const read = () => (url.endsWith('/regions') ? regions : { clients: JSON.parse(JSON.stringify(clients)) })
    const isList = url.endsWith('/system-clients')
    const entry = {
      data: ref<unknown>(isList && listError ? null : read()),
      error: ref<unknown>(isList ? listError : null),
      refresh: async () => {
        entry.data.value = read()
      },
    }
    return entry
  })
}

async function mountPage(role?: string): Promise<VueWrapper> {
  stubGlobals(role)
  const w = mount(SystemAccessPage, { global: { stubs: STUBS } })
  await flushPromises()
  return w
}

const tid = (id: string) => `[data-testid="${id}"]`

beforeEach(() => {
  calls = []
  listError = null
  clients = [
    row({}),
    row({ id: CLIENT_2, name: 'Old exporter', token_hint: 'ffff', revoked_at: '2026-11-22T01:00:00.000Z', last_used_at: '2026-11-21T01:00:00.000Z' }),
  ]
  fetchMock.mockReset()
  fetchMock.mockImplementation(async (url: string, opts: { method?: string; body?: unknown } = {}) => {
    calls.push({ url, method: opts.method ?? 'GET', body: opts.body })
    if (url === '/api/v1/admin/system-clients' && opts.method === 'POST') {
      const body = opts.body as { name: string }
      clients = [...clients, row({ id: '9a1e0000-0000-4000-8000-00000000c003', name: body.name, token_hint: 'z9z9' })]
      return { id: '9a1e0000-0000-4000-8000-00000000c003', name: body.name, token: 'tsk_secret_value_once', token_hint: 'z9z9' }
    }
    if (url.startsWith('/api/v1/admin/projects?')) return { projects: [{ id: PROJECT_1, code: 'PRJ-1', display_name: 'Project one' }] }
    if (/\/revoke$/.test(url)) return { id: CLIENT_1, revoked: true, already_revoked: false }
    throw new Error(`unrouted ${url}`)
  })
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('system access page', () => {
  it('lists identities with scope, token hint, limit and status', async () => {
    const w = await mountPage()
    const active = w.find(tid(`system-access-row-${CLIENT_1}`))
    expect(active.text()).toContain('Timesheet system')
    expect(active.text()).toContain('APAC')
    expect(active.text()).toContain('ends in a1b2')
    expect(active.text()).toContain('60')
    expect(active.text()).toContain('Never')
    expect(active.text()).toContain('Active')
    const revoked = w.find(tid(`system-access-row-${CLIENT_2}`))
    expect(revoked.text()).toContain('Revoked')
    expect(w.find(tid(`system-access-revoke-${CLIENT_2}`)).exists()).toBe(false)
  })

  it('shows the empty state when there are none', async () => {
    clients = []
    const w = await mountPage()
    expect(w.find(tid('system-access-empty')).text()).toContain('No system identities yet')
    expect(w.find(tid('system-access-table')).exists()).toBe(false)
  })

  it('shows an error banner when the list fails to load', async () => {
    listError = new Error('boom')
    const w = await mountPage()
    expect(w.find(tid('fetch-error-banner')).exists()).toBe(true)
  })

  it('shows the access-required view to anyone but the platform role', async () => {
    const w = await mountPage('admin')
    expect(w.text()).toContain('Access required.')
    expect(w.find(tid('system-access-form')).exists()).toBe(false)
  })

  it('creates an identity, shows the token once, and not again after dismissing or remounting', async () => {
    const w = await mountPage()
    expect(w.find(tid('system-access-create')).attributes('disabled')).toBeDefined()
    await w.find(tid('system-access-name')).setValue('Project system')
    await w.find(tid('system-access-region-APAC')).setValue(true)
    await w.find(tid('system-access-rate')).setValue('20')
    await w.find(tid('system-access-form')).trigger('submit')
    await flushPromises()

    const post = calls.find((c) => c.method === 'POST' && c.url === '/api/v1/admin/system-clients')!
    expect(post.body).toEqual({
      name: 'Project system',
      scope_kind: 'regions',
      region_ids: [REGION_A],
      project_ids: [],
      rate_limit_per_minute: 20,
    })
    expect(w.find(tid('system-access-token')).text()).toBe('tsk_secret_value_once')
    expect(w.find(tid('system-access-token-panel')).text()).toContain('cannot be shown again')
    expect(w.find(tid('system-access-curl')).text()).toContain('Bearer tsk_secret_value_once')
    expect(w.find(tid('system-access-feed-url')).text()).toContain('/api/v1/feed/project-costs')
    expect(w.text()).toContain('ends in z9z9')

    await w.find(tid('system-access-token-done')).trigger('click')
    expect(w.find(tid('system-access-token')).exists()).toBe(false)
    expect(w.html()).not.toContain('tsk_secret_value_once')

    const again = await mountPage()
    expect(again.html()).not.toContain('tsk_secret_value_once')
  })

  it('reports a refused create on the result toast and shows no token', async () => {
    fetchMock.mockImplementationOnce(async () => {
      throw new Error('refused')
    })
    const w = await mountPage()
    await w.find(tid('system-access-name')).setValue('Project system')
    await w.find(tid('system-access-region-APAC')).setValue(true)
    await w.find(tid('system-access-form')).trigger('submit')
    await flushPromises()
    expect(w.find(tid('admin-system-access-toast-err')).exists()).toBe(true)
    expect(w.find(tid('system-access-token')).exists()).toBe(false)
  })

  it('asks before revoking, then calls the revoke endpoint', async () => {
    const w = await mountPage()
    await w.find(tid(`system-access-revoke-${CLIENT_1}`)).trigger('click')
    expect(w.find(tid('system-access-revoke-dialog')).exists()).toBe(true)
    expect(calls.some((c) => c.url.endsWith('/revoke'))).toBe(false)

    await w.find(tid('system-access-revoke-confirm')).trigger('click')
    await flushPromises()
    const call = calls.find((c) => c.url.endsWith('/revoke'))!
    expect(call.url).toBe(`/api/v1/admin/system-clients/${CLIENT_1}/revoke`)
    expect(call.method).toBe('POST')
    expect(w.find(tid('admin-system-access-toast-ok')).exists()).toBe(true)
    expect(w.find(tid('system-access-revoke-dialog')).exists()).toBe(false)
  })

  it('cancelling the dialog does not revoke', async () => {
    const w = await mountPage()
    await w.find(tid(`system-access-revoke-${CLIENT_1}`)).trigger('click')
    await w.find(tid('system-access-revoke-cancel')).trigger('click')
    expect(calls.some((c) => c.url.endsWith('/revoke'))).toBe(false)
  })

  it('searches the region\'s projects on the server, so one past the first 200 can be chosen', async () => {
    vi.useFakeTimers()
    try {
      const w = await mountPage()
      await w.find(tid('system-access-kind-projects')).setValue(true)
      await flushPromises()
      await w.find(tid('system-access-project-search')).setValue('late code')
      await vi.advanceTimersByTimeAsync(400)
      await flushPromises()
      expect(calls.some((c) => c.url === `/api/v1/admin/projects?region=${REGION_A}&limit=200&q=late%20code`)).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores a slower earlier project response that arrives after a newer one', async () => {
    const pending: Array<(v: unknown) => void> = []
    const base = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation((url: string, opts?: { method?: string; body?: unknown }) => {
      if (url.includes('&q=')) {
        calls.push({ url, method: 'GET', body: undefined })
        return new Promise((resolve) => pending.push(resolve))
      }
      if (url.startsWith('/api/v1/admin/projects?')) {
        calls.push({ url, method: 'GET', body: undefined })
        return new Promise((resolve) => pending.push(resolve))
      }
      return base(url, opts)
    })
    vi.useFakeTimers()
    try {
      const w = await mountPage()
      await w.find(tid('system-access-kind-projects')).setValue(true)
      await flushPromises()
      await w.find(tid('system-access-project-search')).setValue('new')
      await vi.advanceTimersByTimeAsync(400)
      expect(pending).toHaveLength(2)
      pending[1]!({ projects: [{ id: PROJECT_1, code: 'NEW-1', display_name: 'New' }] })
      await flushPromises()
      pending[0]!({ projects: [{ id: '9a1e0000-0000-4000-8000-00000000b002', code: 'OLD-1', display_name: 'Old' }] })
      await flushPromises()
      expect(w.find(tid('system-access-project-NEW-1')).exists()).toBe(true)
      expect(w.find(tid('system-access-project-OLD-1')).exists()).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})
