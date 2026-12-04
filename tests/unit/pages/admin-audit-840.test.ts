// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { ref, type Ref } from 'vue'
import Page from '../../../app/pages/admin/audit.vue'
import { stubServerClock } from '../../helpers/server-clock'

vi.mock('../../../app/composables/useViewerZone', async () => {
  const { ref } = await import('vue')
  return { useViewerZone: () => ({ timeZone: ref('UTC'), isLocal: ref(false) }) }
})

interface Entry {
  data: Ref<unknown>
  error: Ref<unknown>
  refresh: ReturnType<typeof vi.fn>
  status: Ref<string>
  url: () => string
}
const fetches: Entry[] = []

const PEOPLE = {
  id: 'e1',
  eventType: 'teammate-role-changed',
  actorTeammateId: 'a1',
  actorName: 'Ada Lovelace',
  actorEmail: 'veli@example.com',
  actorSystem: 'admin-ui',
  automatic: false,
  subjectName: 'Ali Sadreddini',
  impersonatorOid: null,
  subjectKind: 'teammate',
  subjectId: 's1',
  payload: { previousRole: 'developer', newRole: 'manager', apiKey: '[hidden]' },
  tsRecorded: '2026-11-25T09:05:00.000Z',
}
const AUTO = {
  id: 'e2',
  eventType: 'attribution-org-unclassified',
  actorTeammateId: null,
  actorName: null,
  actorEmail: null,
  actorSystem: 'read-joiner',
  automatic: true,
  subjectName: 'Phil Hawkshaw',
  impersonatorOid: null,
  subjectKind: 'session',
  subjectId: 's2',
  payload: { organization_id: 'org-1' },
  tsRecorded: '2026-11-25T09:06:00.000Z',
}

function stubGlobals() {
  vi.stubGlobal('definePageMeta', () => {})
  vi.stubGlobal('useSession', () => ({ session: ref({ role: 'admin', regionId: 'r1' }) }))
  vi.stubGlobal('useLazyFetch', (url: string | (() => string)) => {
    const u = typeof url === 'function' ? url : () => url
    const isList = u().startsWith('/api/v1/admin/audit?')
    const entry: Entry = {
      url: u,
      error: ref(null),
      status: ref('success'),
      data: ref(isList ? null : { actors: [{ teammateId: 'a1', name: 'Ada Lovelace', email: 'veli@example.com' }], truncated: false }),
      refresh: vi.fn(async () => {
        if (isList) {
          const people = u().includes('mode=people')
          entry.data.value = { events: [people ? PEOPLE : AUTO], total: 1, totalCapped: false, limit: 50, offset: 0 }
        }
      }),
    }
    fetches.push(entry)
    return entry
  })
}

const STUBS = {
  UiPageHead: { props: ['title', 'sub'], template: '<div><h1>{{ title }}</h1><p>{{ sub }}</p></div>' },
  UiCard: { template: '<div><slot /></div>' },
  UiBadge: { template: '<span><slot /></span>' },
  UiButton: { template: '<button><slot /></button>' },
  UiEmptyState: { template: '<div />' },
  UiFetchErrorBanner: { template: '<div />' },
  UiAuxFetchError: { template: '<div />' },
}

const list = () => fetches.filter((f) => f.url().startsWith('/api/v1/admin/audit?'))[0]!

beforeEach(() => {
  fetches.length = 0
  stubGlobals()
  stubServerClock('2026-11-25T12:00:00Z')
})
afterEach(() => vi.unstubAllGlobals())

describe('Audit log page (#840)', () => {
  it('opens on People\'s actions, 7 days back from the SERVER clock, and says what happened in words', async () => {
    const w = mount(Page, { global: { stubs: STUBS } })
    await flushPromises()
    const url = list().url()
    expect(url).toContain('mode=people')
    expect(url).toContain(`since=${encodeURIComponent('2026-11-18T12:00:00.000Z')}`)
    expect(w.get('[data-testid="admin-audit-line-e1"]').text()).toBe("Ada Lovelace changed Ali Sadreddini's role from developer to manager")
    expect(w.get('[data-testid="admin-audit-line-e1"] span').attributes('title')).toBe('veli@example.com')
    expect(w.text()).not.toContain('Append-only')
    expect(w.text()).not.toContain('teammate-role-changed')
  })

  it('waits for the server clock before reading, so the window is never the browser\'s', async () => {
    const clock = stubServerClock(null)
    mount(Page, { global: { stubs: STUBS } })
    await flushPromises()
    expect(list().refresh).not.toHaveBeenCalled()
    clock.value.value = stubServerClock('2026-11-25T12:00:00Z').value.value
    await flushPromises()
    expect(list().refresh).toHaveBeenCalled()
  })

  it('Automatic never names a person as the actor', async () => {
    const w = mount(Page, { global: { stubs: STUBS } })
    await flushPromises()
    await w.get('[data-testid="admin-audit-mode-automatic"]').trigger('click')
    await flushPromises()
    expect(list().url()).toContain('mode=automatic')
    expect(w.find('[data-testid="admin-audit-actor-filter"]').exists()).toBe(false)
    await w.get('[data-testid="admin-audit-row-e2"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="admin-audit-panel-actor"]').text()).toBe('Automatic: TokenScope (read joiner)')
    expect(w.get('[data-testid="admin-audit-panel"]').text()).not.toContain('@')
  })

  it('opens a side panel with before and after as fields, and keeps the raw record one click further', async () => {
    const w = mount(Page, { global: { stubs: STUBS } })
    await flushPromises()
    await w.get('[data-testid="admin-audit-row-e1"]').trigger('click')
    await flushPromises()
    const changes = w.get('[data-testid="admin-audit-changes"]').text()
    expect(changes).toContain('Role')
    expect(changes).toContain('developer')
    expect(changes).toContain('manager')
    expect(w.find('[data-testid="admin-audit-raw"]').exists()).toBe(false)
    await w.get('[data-testid="admin-audit-raw-toggle"]').trigger('click')
    expect(w.get('[data-testid="admin-audit-raw"]').text()).toContain('"previousRole": "developer"')
    await w.get('[data-testid="admin-audit-panel-close"]').trigger('click')
    expect(w.find('[data-testid="admin-audit-panel"]').exists()).toBe(false)
  })

  it('Next is disabled while a page loads, so one cursor is never pushed twice', async () => {
    const w = mount(Page, { global: { stubs: STUBS } })
    await flushPromises()
    const l = list()
    l.data.value = { events: [PEOPLE], total: 99, totalCapped: false, limit: 50, offset: 0, nextCursor: '2026-11-25 09:05:00+00|9a1e0000-0000-4000-8000-000000000001' }
    l.refresh.mockImplementation(async () => { l.status.value = 'pending' })
    await flushPromises()
    const next = w.findAll('button').find((b) => b.text().includes('Next'))!
    expect(next.attributes('disabled')).toBeUndefined()
    await next.trigger('click')
    await flushPromises()
    expect(next.attributes('disabled')).toBeDefined()
    await next.trigger('click')
    await flushPromises()
    expect(l.url().match(/before=/g)).toHaveLength(1)
  })

  it('has no date pickers (their format followed the browser) and no raw event-type list', async () => {
    const w = mount(Page, { global: { stubs: STUBS } })
    await flushPromises()
    expect(w.find('input[type="datetime-local"]').exists()).toBe(false)
    const areas = w.get('[data-testid="admin-audit-area-filter"]').text()
    for (const a of ['People', 'Projects', 'Settings', 'Providers']) expect(areas).toContain(a)
    expect(areas).not.toContain('teammate-role-changed')
  })
})
