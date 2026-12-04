// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { isRef, ref, type Ref } from 'vue'
import Page from '../../../app/pages/assignments.vue'
import type { AssignmentOptions, AssignmentView } from '../../../shared/schemas/usage-assignment'

vi.mock('../../../app/composables/useViewerZone', async () => {
  const { ref } = await import('vue')
  return { useViewerZone: () => ({ timeZone: ref('UTC'), isLocal: ref(false) }) }
})

const A1 = '9a1e0000-0000-4000-8000-0000000000a1'
const A2 = '9a1e0000-0000-4000-8000-0000000000a2'
const A3 = '9a1e0000-0000-4000-8000-0000000000a3'
const UNIT = '9a1e0000-0000-4000-8000-0000000000f1'
const PROJECT = '9a1e0000-0000-4000-8000-000000000001'
const NONE = { edit: false, end: false, delete: false, decide: false, confirm: false }

function view(id: string, over: Partial<AssignmentView> = {}): AssignmentView {
  return {
    id,
    status: 'active',
    replacesId: null,
    changeId: null,
    version: 1,
    shares: [{ projectId: PROJECT, projectName: 'Q3 Results Briefing', pct: 100, accepted: true, projectEnded: false }],
    people: [],
    peopleCount: 0,
    units: [{ id: UNIT, name: 'Finance' }],
    coveredCount: 236,
    fromDay: '2026-09-01',
    toDay: '2026-11-30',
    tools: null,
    activity: null,
    note: null,
    createdBy: { id: 'x', name: 'Mara Lind', active: true },
    createdAt: '2026-09-01T08:00:00.000Z',
    lapseAt: null,
    confirmDue: null,
    updating: null,
    can: { ...NONE },
    ...over,
  }
}

const OPTIONS: AssignmentOptions = {
  canAssign: true,
  orgTree: true,
  unitsMore: false,
  units: [{ id: UNIT, name: 'Finance', regionCode: 'emea', depth: 2, people: 236 }],
  tools: ['claude-code'],
  earliestDay: '2025-11-01',
  today: '2026-11-21',
}

interface Setup {
  list?: { assignments: AssignmentView[]; more: boolean }
  listError?: unknown
  options?: AssignmentOptions | null
  optionsError?: unknown
  projectLookupFails?: boolean
  waiting?: AssignmentView[]
  query?: Record<string, string>
  one?: (id: string) => AssignmentView
}

let listUrl: Ref<string>
let refreshes: Record<string, ReturnType<typeof vi.fn>>
let fetched: Array<{ url: string; query?: Record<string, unknown> }>
let navigations: unknown[]
let routeQuery: Ref<Record<string, string>>

const STUBS = {
  AdminResultToast: {
    props: ['toast', 'testid'],
    template: `<div v-if="toast" :data-testid="testid" :data-kind="toast.kind">{{ toast.message }}</div>`,
  },
  UiTabs: {
    props: ['tabs', 'modelValue'],
    emits: ['update:modelValue'],
    template: `<div><button v-for="t in tabs" :key="t.key" :data-tab="t.key" :data-count="t.count" @click="$emit('update:modelValue', t.key)">{{ t.label }}</button></div>`,
  },
  AssignmentDetail: {
    props: ['a', 'today'],
    emits: ['close', 'edit', 'changed'],
    template: `<div data-testid="detail-stub" :data-id="a.id" :data-today="today">
      <button data-testid="detail-edit" @click="$emit('edit')" />
      <button data-testid="detail-gone" @click="$emit('changed', { message: 'Deleted.', gone: true })" />
    </div>`,
  },
  AssignPeopleDialog: {
    props: ['open', 'options', 'editing', 'presetUnitId', 'presetProject'],
    emits: ['close', 'saved'],
    template: `<div v-if="open" data-testid="dialog-stub" :data-editing="editing?.id ?? ''" :data-unit="presetUnitId ?? ''" :data-project="presetProject?.name ?? ''">
      <button data-testid="dialog-saved" @click="$emit('saved', { id: '${A3}', status: 'waiting' })" />
    </div>`,
  },
}

async function mountPage(s: Setup = {}) {
  routeQuery.value = s.query ?? {}
  vi.stubGlobal('useFetch', (url: Ref<string> | string, opts: { key: string }) => {
    const refresh = vi.fn(async () => {})
    refreshes[opts.key] = refresh
    if (opts.key === 'assignments-list') {
      if (isRef(url)) listUrl = url
      return {
        data: ref(s.listError ? { assignments: [], more: false } : (s.list ?? { assignments: [], more: false })),
        error: ref(s.listError ?? null),
        pending: ref(false),
        refresh,
      }
    }
    if (opts.key === 'assignments-options') {
      return {
        data: ref(s.optionsError ? null : s.options === undefined ? OPTIONS : s.options),
        error: ref(s.optionsError ?? null),
        pending: ref(false),
        refresh,
      }
    }
    return { data: ref({ assignments: s.waiting ?? [], more: false }), error: ref(null), pending: ref(false), refresh }
  })
  vi.stubGlobal('$fetch', async (url: string, opts: { query?: Record<string, unknown> } = {}) => {
    fetched.push({ url, query: opts.query })
    if (url === '/api/v1/assignments/projects') {
      if (s.projectLookupFails) throw Object.assign(new Error('boom'), { statusCode: 500 })
      return { projects: opts.query?.id === PROJECT ? [{ id: PROJECT, code: 'Q3', name: 'Q3 Results Briefing', regionCode: 'emea', runs: false }] : [] }
    }
    if (url.includes('&offset=')) return { assignments: [view(A2), view(A3)], more: false }
    const id = url.split('/').pop()!
    if (!s.one) throw Object.assign(new Error('404'), { statusCode: 404 })
    return s.one(id)
  })
  const w = mount(Page, { global: { stubs: STUBS } })
  await flushPromises()
  return w
}
const text = (w: { text(): string }) => w.text().replace(/\s+/g, ' ')

beforeEach(() => {
  refreshes = {}
  fetched = []
  navigations = []
  routeQuery = ref({})
  vi.stubGlobal('useRoute', () => ({
    get query() {
      return routeQuery.value
    },
  }))
  vi.stubGlobal('navigateTo', async (to: unknown) => {
    navigations.push(to)
  })
})
afterEach(() => vi.unstubAllGlobals())

describe('who sees what', () => {
  it('holds nothing while the preview is off', async () => {
    const w = await mountPage({ listError: { statusCode: 404 }, options: null })
    expect(w.find('[data-testid="assignments-not-here"]').exists()).toBe(true)
    expect(text(w)).not.toContain('Put people on a budget')
    expect(w.find('[data-testid="assignments-list"]').exists()).toBe(false)
  })

  it('someone with nothing in scope is told what assignments are and who makes them, not refused', async () => {
    const w = await mountPage({ options: { ...OPTIONS, canAssign: false, units: [] } })
    const empty = w.find('[data-testid="assignments-nothing-in-scope"]')
    expect(empty.exists()).toBe(true)
    expect(w.find('[data-testid="assignments-new"]').exists()).toBe(false)
    expect(w.find('[data-testid="assignments-list"]').exists()).toBe(false)
    expect(navigations).toHaveLength(0)
  })

  it('a project manager with assignments in scope sees them, and cannot make one', async () => {
    const w = await mountPage({ options: { ...OPTIONS, canAssign: false, units: [] }, list: { assignments: [view(A1)], more: false } })
    expect(w.find('[data-testid="assignments-nothing-in-scope"]').exists()).toBe(false)
    expect(w.find(`[data-testid="assignment-row-${A1}"]`).exists()).toBe(true)
    expect(w.find('[data-testid="assignments-new"]').exists()).toBe(false)
  })

  it('someone who may assign with none yet gets the list\'s own empty line and the button', async () => {
    const w = await mountPage()
    expect(w.find('[data-testid="assignments-nothing-in-scope"]').exists()).toBe(false)
    expect(text(w.find('[data-testid="assignments-empty"]'))).toContain('None yet.')
    expect(w.find('[data-testid="assignments-new"]').exists()).toBe(true)
  })

  it('a failed list says so, and is not drawn as an empty one', async () => {
    const w = await mountPage({ listError: { statusCode: 500 } })
    expect(w.find('[data-testid="assignments-not-here"]').exists()).toBe(false)
    expect(w.find('[data-testid="assignments-empty"]').exists()).toBe(false)
    expect(w.find('[data-testid="assignments-nothing-in-scope"]').exists()).toBe(false)
    expect(text(w.find('[data-testid="fetch-error-banner"]'))).toContain("Couldn't load the assignments. ")
  })

  it('says so when what the viewer may do did not load, and offers another try', async () => {
    const w = await mountPage({ optionsError: { statusCode: 500 }, list: { assignments: [view(A1)], more: false } })
    const alert = w.find('[data-testid="assignments-options-error"]')
    expect(text(alert)).toContain('Part of this screen could not be loaded')
    expect(w.find('[data-testid="assignments-nothing-in-scope"]').exists()).toBe(false)
    expect(w.find('[data-testid="assignments-new"]').exists()).toBe(false)
    await w.find('[data-testid="assignments-options-retry"]').trigger('click')
    expect(refreshes['assignments-options']).toHaveBeenCalledTimes(1)
    const off = await mountPage({ optionsError: { statusCode: 404 }, listError: { statusCode: 404 } })
    expect(off.find('[data-testid="assignments-options-error"]').exists()).toBe(false)
  })
})

describe('the list', () => {
  it('draws one row per assignment with its state, and "Decide" where the viewer is asked', async () => {
    const w = await mountPage({
      list: {
        assignments: [
          view(A1, { updating: { daysLeft: 4 } }),
          view(A2, { status: 'waiting', shares: [{ projectId: PROJECT, projectName: 'Q3 Results Briefing', pct: 100, accepted: false, projectEnded: false }], can: { ...NONE, decide: true } }),
        ],
        more: false,
      },
      waiting: [view(A2)],
    })
    const first = w.find(`[data-testid="assignment-row-${A1}"]`)
    expect(text(first)).toContain('Everyone in Finance')
    expect(text(first)).toContain('236 people · by Mara Lind')
    expect(text(first)).toContain('1 Sep to 30 Nov 2026')
    expect(first.find('[data-state]').attributes('data-state')).toBe('active')
    expect(first.find('[data-flag="updating"]').exists()).toBe(true)
    expect(w.find(`[data-testid="assignment-row-${A2}"] [data-state]`).attributes('data-state')).toBe('waiting')
    expect(w.find(`[data-testid="assignment-open-${A1}"]`).text()).toBe('Open')
    expect(w.find(`[data-testid="assignment-open-${A2}"]`).text()).toBe('Decide')
    expect(w.find('[data-tab="waiting"]').attributes('data-count')).toBe('1')
  })

  it('opening a row goes to its address', async () => {
    const w = await mountPage({ list: { assignments: [view(A1)], more: false } })
    await w.find(`[data-testid="assignment-open-${A1}"]`).trigger('click')
    expect(navigations).toEqual([{ path: '/assignments', query: { id: A1 } }])
  })

  it('asks the server for the view and the states chosen', async () => {
    const w = await mountPage({ list: { assignments: [view(A1)], more: false } })
    expect(listUrl.value).toBe('/api/v1/assignments?view=all&limit=50')
    await w.find('[data-testid="assignments-which"]').setValue('closed')
    expect(listUrl.value).toBe('/api/v1/assignments?view=all&limit=50&status=declined%2Clapsed')
    await w.find('[data-tab="mine"]').trigger('click')
    expect(listUrl.value).toBe('/api/v1/assignments?view=mine&limit=50&status=declined%2Clapsed')
    await w.find('[data-tab="waiting"]').trigger('click')
    expect(listUrl.value).toBe('/api/v1/assignments?view=waiting&limit=50')
    expect(w.find('[data-testid="assignments-which"]').exists()).toBe(false)
  })

  it('"Show more" asks for the next page and never draws a row twice', async () => {
    const w = await mountPage({ list: { assignments: [view(A1), view(A2)], more: true } })
    await w.find('[data-testid="assignments-more"]').trigger('click')
    await flushPromises()
    expect(fetched.at(-1)!.url).toBe('/api/v1/assignments?view=all&limit=50&offset=2')
    expect(w.findAll('tbody tr')).toHaveLength(3)
    expect(w.find('[data-testid="assignments-more"]').exists()).toBe(false)
  })
})

describe('one assignment, from the address', () => {
  it('?id= loads that assignment and shows it with the server\'s day', async () => {
    const w = await mountPage({ query: { id: A1 }, one: (id) => view(id) })
    expect(fetched[0]!.url).toBe(`/api/v1/assignments/${A1}`)
    const d = w.find('[data-testid="detail-stub"]')
    expect(d.attributes('data-id')).toBe(A1)
    expect(d.attributes('data-today')).toBe('2026-11-21')
  })

  it('an id that is not one never reaches the API', async () => {
    const w = await mountPage({ query: { id: '../../admin/users' } })
    expect(fetched).toHaveLength(0)
    expect(w.find('[data-testid="detail-stub"]').exists()).toBe(false)
  })

  it('one that is gone or out of sight says so, with a way back to the list', async () => {
    const w = await mountPage({ query: { id: A1 } })
    expect(text(w.find('[data-testid="assignment-open-error"]'))).toContain('That assignment is not here.')
    await w.find('[data-testid="assignment-open-dismiss"]').trigger('click')
    expect(navigations).toEqual([{ path: '/assignments', query: {} }])
  })

  it('Change opens the editor on it', async () => {
    const w = await mountPage({ query: { id: A1 }, one: (id) => view(id, { can: { ...NONE, edit: true } }) })
    await w.find('[data-testid="detail-edit"]').trigger('click')
    expect(w.find('[data-testid="dialog-stub"]').attributes('data-editing')).toBe(A1)
  })

  it('after a delete it goes back to the list, says what happened and reloads', async () => {
    const w = await mountPage({ query: { id: A1 }, one: (id) => view(id) })
    await w.find('[data-testid="detail-gone"]').trigger('click')
    await flushPromises()
    expect(navigations).toEqual([{ path: '/assignments', query: {} }])
    expect(text(w)).toContain('Deleted.')
    for (const key of ['assignments-list', 'assignments-waiting', 'assignments-options']) {
      expect(refreshes[key], key).toHaveBeenCalledTimes(1)
    }
  })
})

describe('the editor, from the address', () => {
  it('"Put people on a budget" opens it empty', async () => {
    const w = await mountPage()
    expect(w.find('[data-testid="dialog-stub"]').exists()).toBe(false)
    await w.find('[data-testid="assignments-new"]').trigger('click')
    const d = w.find('[data-testid="dialog-stub"]')
    expect(d.attributes('data-editing')).toBe('')
    expect(d.attributes('data-unit')).toBe('')
  })

  it('?assign=1&unit= opens it on that unit', async () => {
    const w = await mountPage({ query: { assign: '1', unit: UNIT } })
    expect(w.find('[data-testid="dialog-stub"]').attributes('data-unit')).toBe(UNIT)
  })

  it('?assign=1&project= opens it on that project, named by the server', async () => {
    const w = await mountPage({ query: { assign: '1', project: PROJECT } })
    expect(fetched).toContainEqual({ url: '/api/v1/assignments/projects', query: { id: PROJECT } })
    expect(w.find('[data-testid="dialog-stub"]').attributes('data-project')).toBe('Q3 Results Briefing')
  })

  it('a project the server does not offer (ended, unknown) is not preselected', async () => {
    const w = await mountPage({ query: { assign: '1', project: A3 } })
    const d = w.find('[data-testid="dialog-stub"]')
    expect(d.exists()).toBe(true)
    expect(d.attributes('data-project')).toBe('')
    expect(w.find('[data-testid="assignments-toast"]').exists()).toBe(false)
  })

  it('a project lookup that fails still opens the editor, and says the project is not filled in', async () => {
    const w = await mountPage({ query: { assign: '1', project: PROJECT }, projectLookupFails: true })
    const d = w.find('[data-testid="dialog-stub"]')
    expect(d.exists()).toBe(true)
    expect(d.attributes('data-project')).toBe('')
    expect(text(w.find('[data-testid="assignments-toast"]'))).toContain('The project could not be looked up')
  })

  it('does not open for someone who may not assign', async () => {
    const w = await mountPage({ query: { assign: '1', unit: UNIT }, options: { ...OPTIONS, canAssign: false, units: [] } })
    expect(w.find('[data-testid="dialog-stub"]').exists()).toBe(false)
  })

  it('after a save it says it is waiting, opens the new assignment and reloads', async () => {
    const w = await mountPage()
    await w.find('[data-testid="assignments-new"]').trigger('click')
    await w.find('[data-testid="dialog-saved"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="dialog-stub"]').exists()).toBe(false)
    expect(text(w)).toContain('Saved. It is waiting to be accepted; nothing counts until then.')
    expect(navigations).toEqual([{ path: '/assignments', query: { id: A3 } }])
    expect(refreshes['assignments-list']).toHaveBeenCalledTimes(1)
  })
})
