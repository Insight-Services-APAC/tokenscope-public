// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, reactive, ref, type Ref } from 'vue'
import { DOMWrapper, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import SortDialog from '../../../app/components/sort/SortDialog.vue'
import SortMyWorkHost from '../../../app/components/sort/SortMyWorkHost.vue'
import AppHeader from '../../../app/components/nav/AppHeader.vue'
import { useSortMyWork } from '../../../app/composables/useSortMyWork'
import type { MySessionRow, MySortResponse, SessionRef, SortGroup } from '../../../shared/schemas/my-month'

const PORTAL = '9a1e0000-0000-4000-8000-000000000001'
const DATA = '9a1e0000-0000-4000-8000-000000000002'
const FINGERPRINT = 'a'.repeat(64)

const sid = (n: number) => `9a1e0000-0000-4000-8000-${String(n).padStart(12, '0')}`
const refs = (...ns: number[]): SessionRef[] => ns.map((n) => ({ source: 'session', id: sid(n) }))

const group = (key: string, over: Partial<SortGroup> = {}): SortGroup => ({
  key, title: key, detail: '', items: refs(1, 2), sessions: 2, days: 1, usd: '38.000000', suggested: null, ...over,
})

const row = (n: number, over: Partial<MySessionRow> = {}): MySessionRow => ({
  source: 'session', id: sid(n), first_day: '2026-12-15', last_day: '2026-12-18', month_usd: '19.000000', full_usd: '19.000000', tool: 'claude-code',
  models: [], project: null, project_by: null, kind: null, kind_by: null, checked: false, ...over,
})

interface Body { items: SessionRef[]; set: Record<string, unknown>; only_unset?: boolean }
interface Query { show?: string; month?: string; offset: number; limit: number }

interface Server {
  sort: MySortResponse
  sessions: MySessionRow[]
  apply: (body: { items: SessionRef[]; set: Record<string, unknown>; only_unset?: boolean }) => unknown
  worklist: Record<string, unknown>
  defaults: unknown
  copilot: unknown
  calls: Array<{ url: string; method: string; body?: Body; query?: Query }>
}
let server: Server

const emptySort = (): MySortResponse => ({ month: '2026-12', no_project: [], no_kind: [], check: [], totals: { no_project_usd: '0', no_kind_usd: '0', part_kind_usd: '0', sorted: 0 } })
const before = { project_id: null, no_project: false, activity: null, checked: false }
const changedAll = (items: SessionRef[]) => ({ changed: items.map((i) => ({ ...i, before })), skipped: [] })

async function api(url: string, opts: { method?: string; body?: Body; query?: Query } = {}) {
  server.calls.push({ url, method: opts.method ?? 'GET', body: opts.body, query: opts.query })
  if (url === '/api/v1/me/sort') return structuredClone(server.sort)
  if (url === '/api/v1/me/projects') return { projects: [{ id: PORTAL, display_name: 'Client portal' }, { id: DATA, display_name: 'Data platform' }] }
  if (url === '/api/v1/me/activity-types') return { activity_types: [{ label: 'Development' }, { label: 'Review' }] }
  if (url === '/api/v1/me/sessions/untagged') return server.worklist
  if (url === '/api/v1/me/default-project' && !opts.method) {
    if (!server.defaults) throw Object.assign(new Error('off'), { statusCode: 404 })
    return server.defaults
  }
  if (url === '/api/v1/me/copilot-default-project' && !opts.method) return server.copilot
  if (url === '/api/v1/me/sessions') {
    const show = opts.query!.show
    const found = server.sessions.filter((s) => (show === 'mine' ? s.checked || s.project_by === 'person' : true))
    return { month: opts.query!.month, rows: found.slice(opts.query!.offset, opts.query!.offset + opts.query!.limit), total: found.length }
  }
  if (url === '/api/v1/me/sessions/changes') return server.apply(opts.body!)
  if (url === '/api/v1/me/sessions/changes/undo') return changedAll(opts.body!.items)
  return {}
}

const state = new Map<string, Ref<unknown>>()
const route = reactive<{ path: string; query: Record<string, string>; hash: string; fullPath: string }>({ path: '/', query: {}, hash: '', fullPath: '/' })
const replace = vi.fn(async (to: { query: Record<string, string> }) => {
  route.query = to.query
})
const alertCounts = ref<Record<string, number>>({})

beforeEach(() => {
  server = { sort: emptySort(), sessions: [], apply: (b) => changedAll(b.items), worklist: { sessions: [], unaccounted: [], dismissed: { sessions: [], unaccounted: [] } }, defaults: null, copilot: null, calls: [] }
  state.clear()
  route.path = '/'
  route.query = {}
  replace.mockClear()
  alertCounts.value = {}
  vi.stubGlobal('$fetch', vi.fn(api))
  vi.stubGlobal('useState', (key: string, init: () => unknown) => {
    if (!state.has(key)) state.set(key, ref(init()))
    return state.get(key)
  })
  vi.stubGlobal('useRoute', () => route)
  vi.stubGlobal('useRouter', () => ({ replace, push: vi.fn() }))
  vi.stubGlobal('refreshNuxtData', vi.fn(async () => {}))
  vi.stubGlobal('useSession', () => ({ session: ref({ role: 'developer', email: 'ava.lindqvist@example.com' }), devLogin: vi.fn(), logout: vi.fn(), stopImpersonating: vi.fn() }))
  vi.stubGlobal('useDemoFeatures', () => ({ demoCapable: ref(false) }))
  vi.stubGlobal('useAlertCounts', () => ({ countOf: (k: string) => alertCounts.value[k] ?? 0, refresh: vi.fn(), counts: alertCounts, status: ref('success') }))
  vi.stubGlobal('useLazyFetch', () => ({ data: ref(null), refresh: vi.fn(), status: ref('success'), error: ref(null) }))
  vi.stubGlobal('useFetch', () => ({ data: ref(null), refresh: vi.fn(), status: ref('success'), error: ref(null) }))
})

let wrapper: VueWrapper | undefined
afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

const stubs = { NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' }, AlertsCountBadge: true }

async function open(tab?: 'project' | 'kind' | 'check' | 'sorted') {
  useSortMyWork().open(tab)
  const dialog = mount(SortDialog, { global: { stubs }, attachTo: document.body })
  wrapper = dialog
  await flushPromises()
  // why(invariant): the drawer is teleported to the body, so it is read there.
  return Object.assign(new DOMWrapper(document.body), { unmount: () => dialog.unmount() })
}
const choose = async (w: Screen, label: string, value: string) => {
  await w.get(`select[aria-label="${label}"]`).setValue(value)
}
const apply = async (w: Screen) => {
  await w.get('[data-testid="sort-apply"]').trigger('click')
  await flushPromises()
}
type Screen = Awaited<ReturnType<typeof open>>
const changes = () => server.calls.filter((c) => c.url === '/api/v1/me/sessions/changes')

describe('Sort my work: groups', () => {
  beforeEach(() => {
    server.sort = {
      ...emptySort(),
      no_project: [group('large', { title: '2 large sessions', detail: '15 to 18 December' })],
      no_kind: [group('project:portal', { title: 'Client portal', suggested: { kind: { key: 'review', label: 'Review' } } })],
      check: [group('labelled:portal', { title: 'Client portal', detail: 'Labelled Development for me', suggested: { kind: { key: 'development', label: 'Development' } } })],
      totals: { no_project_usd: '38', no_kind_usd: '171', part_kind_usd: '29', sorted: 80 },
    }
  })

  it('opens on the first tab with something in it and shows the four figures', async () => {
    const w = await open()
    expect(w.findAll('[role="tab"]').map((t) => t.text().replace(/\s+/g, ' '))).toEqual(['No project $38', 'No kind of work $171', 'Check the labels 1', 'Already sorted 80'])
    expect(w.get('[role="tab"][aria-selected="true"]').text()).toContain('No project')
    expect(w.get('[data-testid="sort-group"]').text()).toContain('2 sessions, 1 day. 15 to 18 December')
  })

  it('applies a group to the chosen project, only where unset, then offers Undo', async () => {
    const w = await open('project')
    expect(w.get('[data-testid="sort-apply"]').attributes('disabled')).toBeDefined()
    await choose(w, 'Project for 2 large sessions', PORTAL)
    server.sort = { ...server.sort, no_project: [], totals: { ...server.sort.totals, no_project_usd: '0' } }
    await apply(w)
    expect(changes()[0]!.body).toEqual({ items: refs(1, 2), set: { project_id: PORTAL }, only_unset: true })
    expect(w.get('[data-testid="sort-done"]').text()).toBe('On Client portal')
    expect(w.get('#sort-tab-project').text()).toContain('$0')

    server.sort = { ...server.sort, no_project: [group('large', { title: '2 large sessions' })] }
    await w.get('button[aria-label="Undo 2 large sessions"]').trigger('click')
    await flushPromises()
    expect(server.calls.find((c) => c.url.endsWith('/undo'))!.body).toEqual({ items: refs(1, 2) })
    expect(w.find('[data-testid="sort-done"]').exists()).toBe(false)
    expect((w.get('select[aria-label="Project for 2 large sessions"]').element as HTMLSelectElement).value).toBe(PORTAL)
  })

  it('sends "Not for a project" as no project', async () => {
    const w = await open('project')
    await choose(w, 'Project for 2 large sessions', 'none')
    await apply(w)
    expect(changes()[0]!.body!.set).toEqual({ project_id: null })
  })

  it('takes the suggested kind of work without a choice being made', async () => {
    const w = await open('kind')
    await apply(w)
    expect(changes()[0]!.body!.set).toEqual({ kind: 'Review' })
  })

  it('says what is left in sessions that already have a label for the rest', async () => {
    const w = await open('kind')
    expect(w.get('[data-testid="sort-part-kind"]').text()).toContain('Another $29 has no label, in sessions where the rest does.')
    w.unmount()
    expect((await open('project')).find('[data-testid="sort-part-kind"]').exists()).toBe(false)
    wrapper?.unmount()
    server.sort = { ...server.sort, no_kind: [], totals: { ...server.sort.totals, part_kind_at_least: true } }
    const left = await open('kind')
    expect(left.get('[data-testid="sort-empty"]').text()).toBe('No whole session is left to label.')
    expect(left.get('[data-testid="sort-part-kind"]').text()).toContain('At least another $29')
  })

  it('says a suggested label is right, or changes it', async () => {
    const w = await open('check')
    expect(w.get('[data-testid="sort-apply"]').text()).toBe("Yes, that's right")
    await apply(w)
    expect(changes()[0]!.body!.set).toEqual({ checked: true })
    expect(w.get('[data-testid="sort-done"]').text()).toBe('Right: Development')
  })

  it('changes a label that is wrong', async () => {
    const w = await open('check')
    await choose(w, 'Kind of work for Client portal', 'Review')
    expect(w.get('[data-testid="sort-apply"]').text()).toBe('Change it')
    await apply(w)
    expect(changes()[0]!.body!.set).toEqual({ kind: 'Review', checked: true })
  })

  it('says why items were not changed', async () => {
    server.apply = (b) => ({ changed: [{ ...b.items[0]!, before }], skipped: [{ ...b.items[1]!, reason: 'archived' }] })
    const w = await open('project')
    await choose(w, 'Project for 2 large sessions', PORTAL)
    await apply(w)
    expect(w.get('[data-testid="sort-note"]').text()).toBe('1 not changed: the day is archived.')
  })

  it('reads the list again when everything was answered elsewhere', async () => {
    server.apply = (b) => ({ changed: [], skipped: b.items.map((i) => ({ ...i, reason: 'changed-since' })) })
    const w = await open('project')
    await choose(w, 'Project for 2 large sessions', PORTAL)
    server.sort = emptySort()
    await apply(w)
    expect(server.calls.filter((c) => c.url === '/api/v1/me/sort')).toHaveLength(2)
    expect(w.get('[data-testid="sort-notice"]').text()).toContain('2 not changed: answered somewhere else since.')
    expect(w.find('[data-testid="sort-group"]').exists()).toBe(false)
    expect(w.get('[data-testid="sort-empty"]').text()).toContain('Everything has a project')
  })

  it('sends a large group in chunks of 200 and shows how far it is', async () => {
    const many = refs(...Array.from({ length: 540 }, (_, i) => i + 1))
    server.sort.no_project = [group('rest', { title: 'Everything else', items: many, sessions: 540 })]
    let release = () => {}
    server.apply = async (b) => {
      if (changes().length === 2) await new Promise<void>((done) => (release = done))
      return changedAll(b.items)
    }
    const w = await open('project')
    await choose(w, 'Project for Everything else', PORTAL)
    await apply(w)
    expect(w.get('[data-testid="sort-apply"]').text()).toBe('200 of 540')
    release()
    await flushPromises()
    expect(changes().map((c) => c.body!.items.length)).toEqual([200, 200, 140])
    await w.get('button[aria-label="Undo Everything else"]').trigger('click')
    await flushPromises()
    expect(server.calls.filter((c) => c.url.endsWith('/undo')).map((c) => c.body!.items.length)).toEqual([200, 200, 140])
  })

  it('stops at a failed chunk, keeps the choice and what is left, and says how many were done', async () => {
    const many = refs(...Array.from({ length: 300 }, (_, i) => i + 1))
    server.sort.no_project = [group('rest', { title: 'Everything else', items: many, sessions: 300 })]
    server.apply = (b) => {
      if (changes().length > 1) throw new Error('The server is busy.')
      server.sort.no_project = [group('rest', { title: 'Everything else', items: many.slice(200), sessions: 100 })]
      return changedAll(b.items)
    }
    const w = await open('project')
    await choose(w, 'Project for Everything else', PORTAL)
    await apply(w)
    expect(w.get('[data-testid="sort-error"]').text()).toContain('The server is busy. 200 of 300 changed. Try again for the rest.')
    expect((w.get('select').element as HTMLSelectElement).value).toBe(PORTAL)
    expect(w.get('[data-testid="sort-group"]').text()).toContain('100 sessions')
    expect(w.find('[data-testid="sort-done"]').exists()).toBe(false)
    expect(w.text()).toContain('Undo 200')
  })

  it('names the repository project so new work follows, only for a group that is one repository', async () => {
    server.sort.no_project = [group('repo', { title: 'One repository' })]
    server.worklist = { ...server.worklist, repo_groups: [{ repo_fingerprint: FINGERPRINT, sessions: 2, session_ids: [sid(1), sid(2)], suggested_project: null }] }
    const w = await open('project')
    expect(w.get('[data-testid="sort-group"]').text()).not.toContain('will follow')
    await choose(w, 'Project for One repository', PORTAL)
    expect(w.get('[data-testid="sort-group"]').text()).toContain('New work from it will follow')
    await apply(w)
    expect(server.calls.find((c) => c.url === '/api/v1/me/repo-groups/bind')!.body).toEqual({ repo_fingerprint: FINGERPRINT, project_id: PORTAL, session_ids: [sid(1), sid(2)] })
  })

  it('does not bind a group that only partly comes from one repository', async () => {
    server.worklist = { ...server.worklist, repo_groups: [{ repo_fingerprint: FINGERPRINT, sessions: 2, session_ids: [sid(1), sid(9)], suggested_project: null }] }
    const w = await open('project')
    await choose(w, 'Project for 2 large sessions', PORTAL)
    await apply(w)
    expect(server.calls.some((c) => c.url.includes('repo-groups'))).toBe(false)
  })

  it('looks inside a group, changes one item and dismisses one', async () => {
    server.sessions = [row(2), row(1), row(7)]
    const w = await open('project')
    await w.get('[data-testid="sort-look"]').trigger('click')
    await flushPromises()
    expect(w.findAll('[data-testid^="sort-session-"]').map((s) => s.attributes('data-testid'))).toEqual([`sort-session-${sid(1)}`, `sort-session-${sid(2)}`])
    const [first, second] = w.findAll('[data-testid^="sort-session-"]')
    await first!.get('select').setValue(DATA)
    await flushPromises()
    expect(changes()[0]!.body).toEqual({ items: refs(1), set: { project_id: DATA } })
    expect(first!.text()).toContain('Changed')
    await second!.get('[data-testid="sort-dismiss"]').trigger('click')
    await flushPromises()
    expect(server.calls.find((c) => c.url === '/api/v1/me/worklist/bulk')!.body).toEqual({ action: 'dismiss', sessions: [sid(2)], unaccounted: [] })
    expect(second!.text()).toContain('Dismissed')
    await second!.get('[data-undo]').trigger('click')
    await flushPromises()
    expect(server.calls.filter((c) => c.url === '/api/v1/me/worklist/bulk').at(-1)!.body).toMatchObject({ action: 'restore' })
  })

  it('undoes only the last change of an item, as the server does', async () => {
    server.sessions = [row(1)]
    const w = await open('project')
    await w.get('[data-testid="sort-look"]').trigger('click')
    await flushPromises()
    const item = () => w.get(`[data-testid="sort-session-${sid(1)}"]`)
    await item().get('select').setValue(PORTAL)
    await flushPromises()
    await item().get('select').setValue(DATA)
    await flushPromises()
    await item().get('[data-undo]').trigger('click')
    await flushPromises()
    expect((item().get('select').element as HTMLSelectElement).value).toBe(PORTAL)
  })

  it('keeps a group the person is looking inside, after the list no longer has it', async () => {
    server.sessions = [row(1), row(2)]
    const w = await open('project')
    await w.get('[data-testid="sort-look"]').trigger('click')
    await flushPromises()
    server.sort = emptySort()
    await w.findAll('[data-testid="sort-dismiss"]')[0]!.trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="sort-group"]').text()).toContain('Nothing left to choose here')
    expect(w.findAll('[data-testid^="sort-session-"]')).toHaveLength(2)
    expect(w.get('#sort-tab-check').text()).toContain('0')
  })

  it('says after an undo that the repository keeps its project', async () => {
    server.sort.no_project = [group('repo', { title: 'One repository' })]
    server.worklist = { ...server.worklist, repo_groups: [{ repo_fingerprint: FINGERPRINT, sessions: 2, session_ids: [sid(1), sid(2)], suggested_project: null }] }
    const w = await open('project')
    await choose(w, 'Project for One repository', PORTAL)
    await apply(w)
    await w.get('button[aria-label="Undo One repository"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="sort-note"]').text()).toBe('New work from this repository still goes to the project I chose.')
  })

  it('keeps what was chosen when the list cannot be read, and reads it again on request', async () => {
    const real = api
    let fail = true
    vi.stubGlobal('$fetch', vi.fn(async (url: string, opts?: object) => {
      if (url === '/api/v1/me/sort' && fail) throw new Error('Offline.')
      return real(url, opts)
    }))
    const w = await open()
    expect(w.get('[data-testid="sort-failed"]').text()).toContain('Offline.')
    fail = false
    await w.get('[data-testid="sort-failed"] button').trigger('click')
    await flushPromises()
    expect(w.findAll('[data-testid="sort-group"]')).toHaveLength(1)
  })

  it('moves between tabs with the arrow keys', async () => {
    const w = await open('project')
    await w.get('[role="tablist"]').trigger('keydown', { key: 'ArrowRight' })
    await nextTick()
    expect(w.get('[role="tab"][aria-selected="true"]').attributes('id')).toBe('sort-tab-kind')
    expect(document.activeElement?.id).toBe('sort-tab-kind')
    await w.get('[role="tablist"]').trigger('keydown', { key: 'ArrowLeft' })
    await w.get('[role="tablist"]').trigger('keydown', { key: 'ArrowLeft' })
    expect(w.get('[role="tab"][aria-selected="true"]').attributes('id')).toBe('sort-tab-sorted')
  })

  it.each([
    ['project', 'Everything has a project'],
    ['kind', 'Everything has a kind of work'],
    ['check', 'Nothing to check'],
    ['sorted', 'Nothing sorted yet'],
  ] as const)('has its own empty state: %s', async (tab, words) => {
    server.sort = emptySort()
    expect((await open(tab)).text()).toContain(words)
  })

  it('tells a person with no project how to join one', async () => {
    const real = api
    vi.stubGlobal('$fetch', vi.fn(async (url: string, opts?: object) => (url === '/api/v1/me/projects' ? { projects: [] } : real(url, opts))))
    const w = await open('project')
    expect(w.get('[data-testid="sort-join"] a').attributes('href')).toBe('/projects/request')
  })
})

describe('Sort my work: beside the groups', () => {
  it('lists what is sorted, my answers first, and changes one', async () => {
    server.sort.totals.sorted = 2
    server.sessions = [
      row(1, { project: { id: PORTAL, code: 'P', name: 'Client portal' }, project_by: 'repo' }),
      row(2, { project: { id: DATA, code: 'D', name: 'Data platform' }, project_by: 'person' }),
      row(3),
    ]
    const w = await open('sorted')
    expect(w.findAll('[data-testid^="sort-session-"]').map((s) => s.attributes('data-testid'))).toEqual([`sort-session-${sid(2)}`, `sort-session-${sid(1)}`])
    await w.findAll('select[aria-label^="Kind of work"]')[0]!.setValue('Review')
    await flushPromises()
    expect(changes()[0]!.body).toEqual({ items: refs(2), set: { kind: 'Review' } })
  })

  it('offers the default project and sets it, and says nothing where it is off', async () => {
    const off = await open('project')
    expect(off.find('[data-testid="sort-default"]').exists()).toBe(false)
    off.unmount()
    server.defaults = { defaults: [], choices: [{ projectId: PORTAL, projectName: 'Client portal', tools: null }] }
    const w = await open('project')
    await choose(w, 'Default project', PORTAL)
    await flushPromises()
    expect(server.calls.find((c) => c.method === 'PUT')!.body).toEqual({ tool: '*', shares: [{ projectId: PORTAL, pct: 100 }] })
    expect(w.get('[data-testid="sort-default-said"]').text()).toContain('Saved.')
    await w.get('button[aria-label="Undo default project"]').trigger('click')
    await flushPromises()
    expect(server.calls.filter((c) => c.method === 'PUT')[1]!.body).toEqual({ tool: '*', shares: null })
    expect(w.get('[data-testid="sort-default-said"]').text()).toBe('Put back.')
  })

  it('offers a project for Copilot days with no repo, only when there are some', async () => {
    server.copilot = { project: null, set_at: null }
    const none = await open('project')
    expect(none.find('[data-testid="sort-copilot-default"]').exists()).toBe(false)
    none.unmount()
    server.worklist = { ...server.worklist, unaccounted: [{ id: sid(3), tool: 'copilot-cli', day: '2026-12-02', cost_usd: '1' }] }
    const w = await open('project')
    await choose(w, 'Project for my Copilot days with no repo', DATA)
    await w.get('[data-testid="sort-copilot-default"] button').trigger('click')
    await flushPromises()
    expect(server.calls.find((c) => c.method === 'PUT')!.body).toEqual({ project_id: DATA })
  })

  it('brings back a dismissed item', async () => {
    server.worklist = { ...server.worklist, dismissed: { sessions: [], unaccounted: [{ id: sid(4), tool: 'claude-ai', day: '2026-12-03', cost_usd: '2' }] } }
    const w = await open('project')
    await w.get('[data-testid="sort-dismissed"] button').trigger('click')
    await w.get('button[aria-label="Restore 3 Dec"]').trigger('click')
    await flushPromises()
    expect(server.calls.find((c) => c.url === '/api/v1/me/worklist/bulk')!.body).toEqual({ action: 'restore', sessions: [], unaccounted: [sid(4)] })
  })

  it('tells the pages that listen after a change, until they are gone', async () => {
    server.sort.no_project = [group('large', { title: 'Large' })]
    const heard = vi.fn()
    const scope = effectScope()
    scope.run(() => useSortMyWork().onSorted(heard))
    const w = await open('project')
    await choose(w, 'Project for Large', PORTAL)
    await apply(w)
    expect(heard).toHaveBeenCalledTimes(1)
    scope.stop()
    await w.get('button[aria-label="Undo Large"]').trigger('click')
    await flushPromises()
    expect(heard).toHaveBeenCalledTimes(1)
  })
})

describe('the deep link', () => {
  const host = async () => {
    wrapper = mount(SortMyWorkHost, { global: { stubs: { ...stubs, SortDialog: true, AsyncComponentWrapper: true } } })
    await flushPromises()
    return useSortMyWork()
  }

  it('opens the tab in the address and takes it out of the address on close', async () => {
    route.query = { sort: 'check', month: '2026-11' }
    const sort = await host()
    expect(sort.tab.value).toBe('check')
    expect(replace).not.toHaveBeenCalled()
    sort.close()
    await flushPromises()
    expect(replace).toHaveBeenCalledWith({ query: { month: '2026-11' }, hash: '' })
  })

  it('ignores a value that is no tab, and leaves an address without one alone', async () => {
    route.query = { sort: 'oops' }
    const sort = await host()
    expect(sort.tab.value).toBeNull()
    route.query = {}
    sort.open('kind')
    await flushPromises()
    sort.close()
    await flushPromises()
    expect(replace).not.toHaveBeenCalled()
  })

  it('opens the tab a link to another page asks for, and closes on a page that asks for none', async () => {
    const sort = await host()
    sort.open('kind')
    route.query = { sort: 'check' }
    route.path = '/usage'
    await flushPromises()
    expect(sort.tab.value).toBe('check')
    expect(replace).not.toHaveBeenCalled()
    route.path = '/projects'
    route.query = {}
    await flushPromises()
    expect(sort.tab.value).toBeNull()
  })

  it('takes the older tab names too', async () => {
    const sort = await host()
    sort.open('project')
    expect(sort.tab.value).toBe('project')
  })
})

describe('the header button', () => {
  const header = () => {
    wrapper = mount(AppHeader, { global: { stubs: { ...stubs, SortMyWorkHost: true } } })
    return wrapper
  }

  it.each([[0, null], [7, '7'], [99, '99+'], [140, '99+']])('shows %i waiting as %s', (waiting, text) => {
    alertCounts.value = waiting ? { 'sort-my-work': waiting as number } : {}
    const w = header()
    const badge = w.find('[data-testid="header-sort-count"]')
    expect(badge.exists() ? badge.text() : null).toBe(text)
    expect(w.get('[data-testid="header-sort-my-work"]').attributes('aria-label')).toBe(text ? `Sort my work, ${text} waiting for a project` : 'Sort my work')
  })

  it('opens the dialog, from the header and from the phone menu, which it closes', async () => {
    const w = header()
    await w.get('[data-testid="header-sort-my-work"]').trigger('click')
    expect(useSortMyWork().tab.value).toBe('first')
    useSortMyWork().close()
    await w.get('[data-testid="app-nav-toggle"]').trigger('click')
    await w.get('[data-testid="menu-sort-my-work"]').trigger('click')
    expect(useSortMyWork().tab.value).toBe('first')
    expect(w.find('[data-testid="app-nav-mobile"]').exists()).toBe(false)
  })
})
