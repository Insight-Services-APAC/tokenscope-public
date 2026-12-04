// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { computed, createSSRApp, ref } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { mount, flushPromises } from '@vue/test-utils'
import { stubActivityCardEnv } from '../../helpers/activity-card-env'
import ActivityCard from '../../../app/components/me/ActivityCard.vue'
import { initialActivityFilters } from '../../../app/composables/useActivityFirstPage'
import type { ActivityListResponse, ActivityRow } from '../../../shared/schemas/activity'

const SESSION: ActivityRow = {
  kind: 'session',
  id: 'conv-1234567890ab',
  day: '2026-07-01',
  tool: 'claude-code',
  project_id: 'p1',
  project_code: 'ACME-1',
  project_display_name: 'Acme',
  activity: null,
  tokens: 1000,
  cost_usd: '9.12',
  attributed: true,
  cursor: 'cur-session',
  ts_last: '2026-07-01T11:00:00.000Z',
  ts_first: '2026-07-01T10:00:00.000Z',
  instance_id: 'inst-1',
  device_name: null,
  partly_ended: false,
  ended_project_code: null,
}
const LATER: ActivityRow = { ...SESSION, id: 'conv-later0000001', cursor: 'cur-later' }

const STUBS = {
  UiCard: { template: '<div data-stub="card"><slot /></div>' },
  UiButton: { template: '<button v-bind="$attrs"><slot /></button>' },
  UiEmptyState: { props: ['headline', 'sub'], template: '<div data-stub="empty"><b>{{ headline }}</b><p>{{ sub }}</p><slot /></div>' },
  NuxtLink: { props: ['to'], template: '<a :href="to" v-bind="$attrs"><slot /></a>' },
  UiAuxFetchError: { props: ['error', 'label'], template: '<p v-if="error" data-testid="aux-error">Couldn\'t load {{ label }}</p>' },
  UiToolPill: true,
  UsageModelBadge: true,
  Icon: true,
}
const MOCKS = {
  fmtUsd: (n: number | string) => `$${Number(n).toFixed(2)}`,
  fmtTokens: (n: number) => String(n),
  fmtTimeAgo: () => 'CLOCK-READ ago',
}

function stubFirstPageResolved(page: ActivityListResponse, calls: string[]) {
  vi.stubGlobal('useFetch', (url: string, opts?: { key?: string; immediate?: boolean }) => {
    calls.push(`${url} ${opts?.key ?? ''} immediate=${String(opts?.immediate)}`)
    const status = ref<'success'>('success')
    return { data: ref(page), error: ref(null), status, pending: computed(() => false), refresh: vi.fn(), execute: vi.fn() }
  })
}

beforeEach(() => {
  vi.restoreAllMocks()
})

describe('initialActivityFilters: the key the page and the card both build', () => {
  it('only the address sets filters; a day that is not real, or a reversed range, is left out', () => {
    expect(initialActivityFilters({})).toEqual({})
    expect(initialActivityFilters({ activity_project: 'ACME-1', activity_from: '2026-07-01', activity_to: '2026-07-31' })).toEqual({
      project: 'ACME-1',
      from: '2026-07-01',
      to: '2026-07-31',
    })
    expect(initialActivityFilters({ activity_from: '2026-02-31' })).toEqual({})
    expect(initialActivityFilters({ activity_from: '2026-08-01', activity_to: '2026-07-01', activity_project: 'X' })).toEqual({ project: 'X' })
    expect(initialActivityFilters({ activity_project: ['A', 'B'] })).toEqual({})
  })
})

describe('ActivityCard draws the first page it was handed', () => {
  it('a page that did not start the first page: the card loads it on mount', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ rows: [SESSION], next_cursor: null, has_more: false })
    vi.stubGlobal('$fetch', fetchMock)
    stubActivityCardEnv()
    const wrapper = mount(ActivityCard, { props: {}, global: { stubs: STUBS, mocks: MOCKS } })
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/v1/me/activity')
    expect(wrapper.findAll('tbody tr')).toHaveLength(1)
  })

  it('rows from the first page, with no request of its own', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('$fetch', fetchMock)
    stubActivityCardEnv()
    const calls: string[] = []
    stubFirstPageResolved({ rows: [SESSION], next_cursor: 'c1', has_more: true }, calls)
    const wrapper = mount(ActivityCard, { props: {}, global: { stubs: STUBS, mocks: MOCKS } })
    await flushPromises()

    expect(wrapper.findAll('tbody tr')).toHaveLength(1)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatch(/^\/api\/v1\/me\/activity me-activity-first:.*:\{\} immediate=false$/)
  })

  it('Load more takes over: it appends to the first page on its cursor', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ rows: [LATER], next_cursor: null, has_more: false })
    vi.stubGlobal('$fetch', fetchMock)
    stubActivityCardEnv()
    stubFirstPageResolved({ rows: [SESSION], next_cursor: 'c1', has_more: true }, [])
    const wrapper = mount(ActivityCard, { props: {}, global: { stubs: STUBS, mocks: MOCKS } })
    await flushPromises()

    await wrapper.find('[data-testid="activity-load-more"]').trigger('click')
    await flushPromises()
    expect(fetchMock.mock.calls[0]![1].query.cursor).toBe('c1')
    expect(wrapper.findAll('tbody tr')).toHaveLength(2)
  })

  it('a refresh that fails says so, and does not leave the first page standing as current', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('down'))
    vi.stubGlobal('$fetch', fetchMock)
    stubActivityCardEnv()
    stubFirstPageResolved({ rows: [SESSION], next_cursor: null, has_more: false }, [])
    const wrapper = mount(ActivityCard, { props: {}, global: { stubs: STUBS, mocks: MOCKS } })
    await flushPromises()

    await (wrapper.vm as unknown as { refresh: () => Promise<void> }).refresh()
    await flushPromises()
    expect(wrapper.findAll('tbody tr')).toHaveLength(0)
    expect(wrapper.text()).toMatch(/couldn.t load/i)
  })

  it('the server render draws the rows with a UTC day, never a clock-read "ago"', async () => {
    vi.stubGlobal('$fetch', vi.fn())
    stubActivityCardEnv()
    stubFirstPageResolved({ rows: [SESSION], next_cursor: null, has_more: false }, [])
    const app = createSSRApp(ActivityCard)
    for (const [name, c] of Object.entries(STUBS)) app.component(name, typeof c === 'boolean' ? { template: '<i />' } : c)
    Object.assign(app.config.globalProperties, MOCKS)
    const html = await renderToString(app)

    expect(html).not.toContain('CLOCK-READ')
    const doc = new DOMParser().parseFromString(html, 'text/html')
    const cell = doc.querySelector(`[data-testid="activity-when-${SESSION.id}"]`)
    expect(cell?.textContent?.trim()).toMatch(/1 Jul/)
  })
})
