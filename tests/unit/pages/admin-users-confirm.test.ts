// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ref, watch } from 'vue'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import UsersPage from '../../../app/pages/admin/users.vue'

const ME = '9a1e0000-0000-4000-8000-000000000001'
const SAM = '9a1e0000-0000-4000-8000-000000000002'
const ANN = '9a1e0000-0000-4000-8000-000000000003'
const REGION_A = '9a1e0000-0000-4000-8000-00000000000a'
const REGION_B = '9a1e0000-0000-4000-8000-00000000000b'
const UNIT_1 = '9a1e0000-0000-4000-8000-0000000000c1'
const UNIT_2 = '9a1e0000-0000-4000-8000-0000000000c2'

function user(id: string, email: string, displayName: string | null, over: Record<string, unknown> = {}) {
  return {
    id,
    email,
    displayName,
    role: 'developer',
    regionId: REGION_A,
    regionName: 'APAC',
    orgUnitPath: 'a.b',
    orgUnitName: 'Data and AI',
    orgUnitId: UNIT_1,
    isActive: true,
    usesTokenscope: true,
    joinedAt: '2026-10-01T00:00:00Z',
    lastSyncAt: null,
    lastUsedAt: null,
    ...over,
  }
}

const USERS = {
  users: [user(SAM, 'sam.okafor@example.com', 'Sam Okafor'), user(ANN, 'ann.lee@example.com', 'Ann Lee')],
  total: 2,
  adminCount: 1,
  limit: 25,
  offset: 0,
}

const UNITS = {
  nodes: [
    { id: UNIT_1, code: 'da', depth: '1', unit_type: 'bu', is_cost_owning_unit: true, display_name: 'Data and AI', is_active: true },
    { id: UNIT_2, code: 'pl', depth: '1', unit_type: 'bu', is_cost_owning_unit: true, display_name: 'Platform', is_active: true },
  ],
}

const STUBS = {
  UiPageHead: { props: ['title', 'sub'], template: '<div>{{ title }}</div>' },
  UiButton: { template: '<button type="button"><slot /></button>' },
  UiFetchErrorBanner: { template: '<div />' },
  UiAuxFetchError: { template: '<span />' },
  AddTeammateDialog: { template: '<div />' },
}

type Users = typeof USERS
let usersData: { value: Users }
let fetchCalls: { url: string; opts: { method?: string; body?: unknown } }[]
let fetchImpl: (url: string, opts: { method?: string; body?: unknown }) => Promise<unknown>

function mountPage(role = 'platform-admin', users: Users = USERS): VueWrapper {
  fetchCalls = []
  fetchImpl = async () => ({ ok: true })
  vi.stubGlobal('definePageMeta', () => {})
  vi.stubGlobal('watch', watch)
  vi.stubGlobal('useRoute', () => ({ query: {} }))
  vi.stubGlobal('useSession', () => ({
    session: ref({ role, regionId: REGION_A, teammateId: ME }),
  }))
  vi.stubGlobal('useLazyFetch', (url: unknown) => {
    const u = typeof url === 'function' ? (url as () => string)() : String(url)
    const data = u.includes('/admin/regions')
      ? { regions: [{ id: REGION_A, code: 'A', display_name: 'APAC' }, { id: REGION_B, code: 'B', display_name: 'EMEA' }] }
      : u.includes('/admin/org-units')
        ? UNITS
        : users
    const r = ref(structuredClone(data))
    if (data === users) usersData = r as unknown as { value: Users }
    return { data: r, error: ref(null), refresh: vi.fn(async () => {}) }
  })
  vi.stubGlobal('apiErrorDetail', (_e: unknown, fallback: string) => fallback)
  vi.stubGlobal('$fetch', vi.fn(async (url: string, opts: { method?: string; body?: unknown } = {}) => {
    fetchCalls.push({ url, opts })
    return fetchImpl(url, opts)
  }))
  return mount(UsersPage, { global: { stubs: STUBS }, attachTo: document.body })
}

const T = (id: string) => `[data-testid="${id}"]`
const writes = () => fetchCalls.filter((c) => c.opts.method === 'PATCH' || c.opts.method === 'POST')

async function openPanel(w: VueWrapper, id = SAM) {
  await w.find(T(`admin-users-row-${id}`)).trigger('click')
  await flushPromises()
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('Teammates: rows are read only', () => {
  it('has no field in a row except the tick box', async () => {
    const w = mountPage()
    await flushPromises()
    const row = w.find(T(`admin-users-row-${SAM}`))
    expect(row.findAll('select, textarea')).toHaveLength(0)
    const inputs = row.findAll('input')
    expect(inputs).toHaveLength(1)
    expect(inputs[0]!.attributes('type')).toBe('checkbox')
    expect(w.find(T(`admin-users-revoke-${SAM}`)).exists()).toBe(false)
  })

  it('shows name over email, role, Business Unit, region and last used', async () => {
    const w = mountPage()
    await flushPromises()
    const heads = w.findAll('thead th').map((h) => h.text().trim())
    expect(heads).toEqual(['Select', 'Teammate', 'Role', 'Business Unit', 'Region', 'Last device activity'])
    const cell = w.find(T(`admin-users-teammate-${SAM}`))
    expect(cell.findAll('div').map((d) => d.text())).toEqual(['Sam Okafor', 'sam.okafor@example.com'])
    expect(w.find(T(`admin-users-role-${SAM}`)).text()).toBe('Developer')
    expect(w.find(T(`admin-users-unit-${SAM}`)).text()).toBe('Data and AI')
    expect(w.find(T(`admin-users-region-${SAM}`)).text()).toBe('APAC')
  })

  it('says None seen for a person with no device activity, a date for one who has, and never an em dash', async () => {
    const w = mountPage()
    await flushPromises()
    expect(w.find(T(`admin-users-lastused-${SAM}`)).text()).toBe('None seen')
    usersData.value.users[0]!.lastUsedAt = '2026-11-20T03:04:05Z'
    await flushPromises()
    expect(w.find(T(`admin-users-lastused-${SAM}`)).text()).toContain('2026')
    expect(w.find(T('admin-users')).text()).not.toContain('—')
    expect(w.find(T('admin-users-lastused-note')).text()).toContain('can trail the newest usage')
  })

  it('counts the teammates', async () => {
    const w = mountPage()
    await flushPromises()
    expect(w.find(T('admin-users-count')).text()).toBe('2 teammates')
    usersData.value = { ...structuredClone(USERS), users: [USERS.users[0]!], total: 1 }
    await flushPromises()
    expect(w.find(T('admin-users-count')).text()).toBe('1 teammate')
  })

  it('a teammate with no name shows the email alone', async () => {
    const w = mountPage()
    await flushPromises()
    usersData.value.users[0]!.displayName = null as unknown as string
    await flushPromises()
    const cell = w.find(T(`admin-users-teammate-${SAM}`))
    expect(cell.findAll('div').map((d) => d.text())).toEqual(['sam.okafor@example.com'])
  })

  it('says so about a person who has never signed in', async () => {
    const w = mountPage()
    await flushPromises()
    expect(w.find(T(`admin-users-kind-${SAM}`)).exists()).toBe(false)
    usersData.value.users[0]!.usesTokenscope = false
    await flushPromises()
    const cell = w.find(T(`admin-users-teammate-${SAM}`))
    expect(cell.findAll('div').map((d) => d.text())).toEqual(['Sam Okafor', 'sam.okafor@example.com', 'Has not signed in'])
  })

  it('offers the three ways to list people', async () => {
    const w = mountPage()
    await flushPromises()
    const options = w.findAll(T('admin-users-kind-filter') + ' option').map((o) => o.text())
    expect(options).toEqual(['Everyone', 'Uses TokenScope', 'Has not signed in'])
  })
})

describe('Teammates: the side panel', () => {
  it('opens on a row click, sends nothing, and Cancel closes it', async () => {
    const w = mountPage()
    await flushPromises()
    expect(w.find(T('teammate-panel')).exists()).toBe(false)
    await openPanel(w)
    expect(w.find(T('teammate-panel')).exists()).toBe(true)
    expect(w.find(T('teammate-panel')).text()).toContain('Sam Okafor')
    expect(w.find(T('teammate-panel-save')).attributes('disabled')).toBeDefined()
    expect(fetchCalls).toHaveLength(0)
    await w.find(T('teammate-panel-cancel')).trigger('click')
    await flushPromises()
    expect(w.find(T('teammate-panel')).exists()).toBe(false)
    expect(fetchCalls).toHaveLength(0)
  })

  it('a role change says what it does, then Save sends the same call as before', async () => {
    const w = mountPage()
    await flushPromises()
    await openPanel(w)
    await w.find(T('teammate-panel-role')).setValue('manager')
    const effect = w.find(T('teammate-panel-effect-role')).text()
    expect(effect).toContain('Makes Sam Okafor a Manager')
    expect(effect).toContain('A Manager also sees reports')
    expect(effect).toContain('signed out')
    expect(writes()).toHaveLength(0)
    await w.find(T('teammate-panel-save')).trigger('click')
    await flushPromises()
    expect(writes()).toEqual([{ url: `/api/v1/admin/users/${SAM}`, opts: { method: 'PATCH', body: { role: 'manager' } } }])
    const ok = w.find(T('admin-users-toast-ok'))
    expect(ok.text()).toBe('Sam Okafor is now a Manager.')
    expect(ok.element.closest('[role="status"]')).not.toBeNull()
    expect(w.find(T('teammate-panel')).exists()).toBe(false)
  })

  it('a Business Unit change says devices follow and sends the org-unit call', async () => {
    const w = mountPage()
    await flushPromises()
    await openPanel(w)
    await w.find(T('teammate-panel-unit')).setValue(UNIT_2)
    const effect = w.find(T('teammate-panel-effect-unit')).text()
    expect(effect).toContain('Moves Sam Okafor to Platform')
    expect(effect).toContain("Reports by Business Unit will show Sam Okafor's spend, past and future, under Platform.")
    expect(effect).toContain("Spend tagged to a project stays with that project's Business Unit.")
    expect(effect).toContain('Their devices move with them')
    await w.find(T('teammate-panel-save')).trigger('click')
    await flushPromises()
    expect(writes()).toEqual([
      { url: `/api/v1/admin/users/${SAM}/org-unit`, opts: { method: 'PATCH', body: { org_unit_id: UNIT_2 } } },
    ])
    expect(w.find(T('admin-users-toast-ok')).text()).toBe('Sam Okafor moved to Platform.')
  })

  it('a region change signs them out, lands them unplaced, and sends the region call', async () => {
    const w = mountPage()
    await flushPromises()
    await openPanel(w)
    await w.find(T('teammate-panel-region')).setValue(REGION_B)
    const effect = w.find(T('teammate-panel-effect-region')).text()
    expect(effect).toContain('signed out')
    expect(effect).toContain('unplaced there until you place them in a Business Unit')
    expect(w.find(T('teammate-panel-unit')).attributes('disabled')).toBeDefined()
    await w.find(T('teammate-panel-save')).trigger('click')
    await flushPromises()
    expect(writes()).toEqual([
      { url: `/api/v1/admin/users/${SAM}/region`, opts: { method: 'PATCH', body: { region_id: REGION_B } } },
    ])
    expect(w.find(T('admin-users-toast-ok')).text()).toBe('Sam Okafor moved to EMEA.')
  })

  it('role and Business Unit together are two calls, the unit first', async () => {
    const w = mountPage()
    await flushPromises()
    await openPanel(w)
    await w.find(T('teammate-panel-role')).setValue('manager')
    await w.find(T('teammate-panel-unit')).setValue(UNIT_2)
    await w.find(T('teammate-panel-save')).trigger('click')
    await flushPromises()
    expect(writes().map((c) => c.url)).toEqual([`/api/v1/admin/users/${SAM}/org-unit`, `/api/v1/admin/users/${SAM}`])
  })

  it('a refused change stays in the panel as an alert', async () => {
    const w = mountPage()
    await flushPromises()
    fetchImpl = async () => { throw new Error('403') }
    await openPanel(w)
    await w.find(T('teammate-panel-role')).setValue('platform-admin')
    expect(w.find(T('teammate-panel-effect-role')).text()).toContain('Makes Sam Okafor an Admin')
    await w.find(T('teammate-panel-save')).trigger('click')
    await flushPromises()
    const err = w.find(T('teammate-panel-error'))
    expect(err.text()).toContain('The change for Sam Okafor was refused.')
    expect(err.attributes('role')).toBe('alert')
    expect(w.find(T('teammate-panel')).exists()).toBe(true)
  })

  it('a role that changed while the panel was open is not overwritten', async () => {
    const w = mountPage()
    await flushPromises()
    await openPanel(w)
    await w.find(T('teammate-panel-role')).setValue('platform-admin')
    const next = structuredClone(USERS)
    next.users[0]!.role = 'manager'
    usersData.value = next
    await flushPromises()
    await w.find(T('teammate-panel-save')).trigger('click')
    await flushPromises()
    expect(writes()).toHaveLength(0)
    expect(w.find(T('teammate-panel-error')).text()).toContain('Sam Okafor is a Manager now, changed while that was open')
  })

  it('a region that changed while the panel was open is not overwritten', async () => {
    const w = mountPage()
    await flushPromises()
    await openPanel(w)
    await w.find(T('teammate-panel-region')).setValue(REGION_B)
    const next = structuredClone(USERS)
    next.users[0]!.regionId = REGION_B
    usersData.value = next
    await flushPromises()
    await w.find(T('teammate-panel-save')).trigger('click')
    await flushPromises()
    expect(writes()).toHaveLength(0)
    expect(w.find(T('teammate-panel-error')).text()).toContain('moved to another region while that was open')
  })

  it('a Business Unit that changed while the panel was open is not overwritten', async () => {
    const w = mountPage()
    await flushPromises()
    await openPanel(w)
    await w.find(T('teammate-panel-unit')).setValue(UNIT_2)
    const next = structuredClone(USERS)
    next.users[0]!.orgUnitId = '9a1e0000-0000-4000-8000-0000000000c3'
    next.users[0]!.orgUnitName = 'Security'
    usersData.value = next
    await flushPromises()
    await w.find(T('teammate-panel-save')).trigger('click')
    await flushPromises()
    expect(writes()).toHaveLength(0)
    expect(w.find(T('teammate-panel-error')).text()).toContain('moved to Security by someone else while that was open')
  })

  it('sends nothing when the row left the list', async () => {
    const w = mountPage()
    await flushPromises()
    await openPanel(w)
    await w.find(T('teammate-panel-role')).setValue('manager')
    usersData.value = { ...structuredClone(USERS), users: [], total: 0 }
    await flushPromises()
    await w.find(T('teammate-panel-save')).trigger('click')
    await flushPromises()
    expect(writes()).toHaveLength(0)
    expect(w.find(T('teammate-panel-error')).text()).toContain('is no longer in this list')
  })

  it('you cannot change your own role', async () => {
    const users = { ...structuredClone(USERS), users: [user(ME, 'me@example.com', 'Me Myself')], total: 1 }
    const w = mountPage('platform-admin', users)
    await flushPromises()
    await openPanel(w, ME)
    expect(w.find(T('teammate-panel-role')).attributes('disabled')).toBeDefined()
    expect(w.find(T('teammate-panel-self-note')).text()).toContain('cannot change your own role')
  })

  it('a region admin is not offered the region move', async () => {
    const w = mountPage('admin')
    await flushPromises()
    await openPanel(w)
    expect(w.find(T('teammate-panel-region')).exists()).toBe(false)
    expect(w.find(T('teammate-panel')).text()).toContain('APAC')
  })

  it('Sign out of all devices lives in the panel, not on the row', async () => {
    const w = mountPage()
    await flushPromises()
    expect(w.find(T(`admin-users-row-${SAM}`)).text()).not.toContain('Sign out of all devices')
    await openPanel(w)
    expect(w.find(T('teammate-panel-signout')).text()).toBe('Sign out of all devices')
    expect(w.find(T('teammate-panel-effects-hint')).exists()).toBe(true)
    await w.find(T('teammate-panel-signout')).trigger('click')
    await flushPromises()
    expect(writes()).toEqual([{ url: `/api/v1/admin/users/${SAM}/revoke-sessions`, opts: { method: 'POST', body: {} } }])
    expect(w.find(T('admin-users-toast-ok')).text()).toBe('Sign-out requested: sam.okafor@example.com')
  })
})

describe('Teammates: ticking rows and moving several at once', () => {
  async function tick(w: VueWrapper, ...ids: string[]) {
    for (const id of ids) await w.find(T(`admin-users-select-${id}`)).setValue(true)
    await flushPromises()
  }

  it('ticking a row does not open the panel, and shows the bulk bar', async () => {
    const w = mountPage()
    await flushPromises()
    expect(w.find(T('admin-users-bulk-bar')).exists()).toBe(false)
    await tick(w, SAM, ANN)
    expect(w.find(T('teammate-panel')).exists()).toBe(false)
    expect(w.find(T('admin-users-bulk-count')).text()).toBe('2 selected')
    expect(w.find(T('admin-users-bulk-place-open')).text()).toBe('Move to Business Unit')
    expect(w.find(T('admin-users-bulk-region-open')).text()).toBe('Move to region')
    await w.find(T('admin-users-bulk-clear')).trigger('click')
    expect(w.find(T('admin-users-bulk-bar')).exists()).toBe(false)
  })

  it('the selection survives a change of page', async () => {
    const w = mountPage()
    await flushPromises()
    await tick(w, SAM)
    usersData.value = { ...structuredClone(USERS), users: [USERS.users[1]!], total: 30, offset: 25 }
    await flushPromises()
    expect(w.find(T('admin-users-bulk-count')).text()).toBe('1 selected')
    expect((w.find(T(`admin-users-select-${ANN}`)).element as HTMLInputElement).checked).toBe(false)
  })

  it('Move to Business Unit uses the bulk-place route and names who moved and who could not', async () => {
    const w = mountPage()
    await flushPromises()
    fetchImpl = async () => ({
      batch_id: 'b',
      placed: 1,
      noop: 0,
      failed: 1,
      results: [
        { teammate_id: SAM, status: 'placed' },
        { teammate_id: ANN, status: 'failed', reason: 'That Business Unit is retired.' },
      ],
    })
    await tick(w, SAM, ANN)
    await w.find(T('admin-users-bulk-place-open')).trigger('click')
    await flushPromises()
    await w.find(T('bulk-place-target')).setValue(UNIT_2)
    await w.find(T('bulk-place-submit')).trigger('click')
    await flushPromises()
    expect(writes()).toEqual([
      { url: '/api/v1/admin/users/bulk-place', opts: { method: 'POST', body: { teammate_ids: [SAM, ANN], org_unit_id: UNIT_2 } } },
    ])
    expect(w.find(T('bulk-place-failures')).text()).toContain('Ann Lee')
    const toast = w.find(T('admin-users-toast-err')).text()
    expect(toast).toContain('Moved 1 to Platform: Sam Okafor.')
    expect(toast).toContain('1 could not move: Ann Lee.')
    expect(w.find(T('admin-users-bulk-count')).text()).toBe('1 selected')
  })

  it('Move to region uses the bulk-region route and clears the selection when all moved', async () => {
    const w = mountPage()
    await flushPromises()
    fetchImpl = async () => ({
      batch_id: 'b',
      region_id: REGION_B,
      moved: 2,
      noop: 0,
      failed: 0,
      results: [
        { teammate_id: SAM, status: 'moved' },
        { teammate_id: ANN, status: 'moved' },
      ],
    })
    await tick(w, SAM, ANN)
    await w.find(T('admin-users-bulk-region-open')).trigger('click')
    await flushPromises()
    expect(w.find(T('bulk-region-explainer')).text()).toContain('signed out')
    const options = w.findAll(T('bulk-region-target') + ' option').map((o) => o.text())
    expect(options).toEqual(['Choose a region...', 'EMEA'])
    await w.find(T('bulk-region-target')).setValue(REGION_B)
    await w.find(T('bulk-region-submit')).trigger('click')
    await flushPromises()
    expect(writes()).toEqual([
      { url: '/api/v1/admin/users/bulk-region', opts: { method: 'POST', body: { teammate_ids: [SAM, ANN], region_id: REGION_B } } },
    ])
    expect(w.find(T('admin-users-toast-ok')).text()).toBe('Moved 2 teammates to EMEA: Sam Okafor, Ann Lee.')
    expect(w.find(T('admin-users-bulk-bar')).exists()).toBe(false)
  })

  it('a region admin is not offered the region move', async () => {
    const w = mountPage('admin')
    await flushPromises()
    await tick(w, SAM)
    expect(w.find(T('admin-users-bulk-place-open')).exists()).toBe(true)
    expect(w.find(T('admin-users-bulk-region-open')).exists()).toBe(false)
  })

  it('stops ticking at 200', async () => {
    const many = Array.from({ length: 201 }, (_, i) =>
      user(`9a1e0000-0000-4000-8000-${String(i + 1000).padStart(12, '0')}`, `p${i}@example.com`, `Person ${i}`),
    )
    const w = mountPage('platform-admin', { ...structuredClone(USERS), users: many, total: 201 })
    await flushPromises()
    for (const u of many.slice(0, 200)) await w.find(T(`admin-users-select-${u.id}`)).setValue(true)
    await flushPromises()
    expect(w.find(T('admin-users-bulk-count')).text()).toBe('200 selected')
    expect(w.find(T(`admin-users-select-${many[200]!.id}`)).attributes('disabled')).toBeDefined()
  })
})
