// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import RequestTimes from '../../../app/components/admin/RequestTimes.vue'
import type { RequestTimesResponse, RouteTimes } from '../../../shared/observability/request-times'

vi.mock('../../../app/composables/useViewerZone', async () => {
  const { ref } = await import('vue')
  return { useViewerZone: () => ({ timeZone: ref('UTC') }) }
})

const page = (route: string, p95: number, before: number | null, requests = 100): RouteTimes => ({
  route,
  page: route.startsWith('/'),
  current: { requests, p50Ms: 100, p95Ms: p95 },
  previous: before === null ? null : { requests: 100, p50Ms: 100, p95Ms: before },
  errors: 0,
})
const full: RequestTimesResponse = {
  generatedAt: '2026-12-23T06:00:00.000Z',
  recording: true,
  current: { build: '1.0.14+aaaa1111', firstHour: '2026-12-23T00:00:00.000Z', lastHour: '2026-12-23T05:00:00.000Z' },
  previous: { build: '1.0.14+bbbb2222', firstHour: '2026-12-20T00:00:00.000Z', lastHour: '2026-12-22T23:00:00.000Z' },
  routes: [page('/projects/[code]', 4_200, 1_700), page('/', 900, 850), page('/usage', 300, 900), page('/finops', 1_400, 1_000), page('/help', 200, 900, 3), page('GET /api/v1/me/home', 700, null)],
  recentErrors: [{ route: 'GET /api/v1/me/home', errorClass: 'PostgresError', errors: 2, lastAt: '2026-12-23T05:30:00.000Z' }],
}

const stubs = { UiButton: { template: '<button><slot /></button>' }, UiFetchErrorBanner: { props: ['label'], template: '<p data-testid="banner">{{ label }}</p>' } }
async function show(answer: unknown) {
  const get = vi.fn(async (url: string) => {
    if (url.endsWith('/hours')) return { generatedAt: '', route: '', hours: [{ hour: '2026-12-23T04:00:00.000Z', build: '1.0.14+aaaa1111', requests: 9, p50Ms: 80, p95Ms: 4_000, jobs: [{ worker: 'usage-rollup', minutes: 12.5 }] }] }
    if (answer instanceof Error) throw answer
    return answer
  })
  vi.stubGlobal('$fetch', get)
  const w = mount(RequestTimes, { global: { stubs } })
  await flushPromises()
  return { w, get }
}
afterEach(() => vi.unstubAllGlobals())
const id = (name: string) => `[data-testid="admin-request-times-${name}"]`

describe('Page and request times', () => {
  it('compares two builds of one version, and says slower only when the kept counts can show it', async () => {
    const { w } = await show(full)
    expect(w.get(id('versions')).text()).toContain('1.0.14 (aaaa1111), recorded since 23 Dec 2026, 00:00')
    expect(w.get(id('versions')).text()).toContain('compared with 1.0.14 (bbbb2222)')
    expect(w.get(id('row-/projects/[code]')).text()).toContain('about 2.5 times as long')
    expect(w.get(id('row-/')).text()).toContain('no clear change')
    expect(w.get(id('row-/usage')).text()).toContain('about 67% faster')
    expect(w.get(id('row-/finops')).text()).toContain('about 40% slower')
    expect(w.get(id('row-/help')).text()).toContain('too few to rank')
    expect(w.get(id('row-/projects/[code]')).text()).toContain('about 4.2s')
    expect(w.get(id('versions')).text()).toContain('Times of day are in UTC.')
    expect(w.find(id('row-GET /api/v1/me/home')).exists()).toBe(false)
  })

  it('switches to the API and lists recent errors by class', async () => {
    const { w } = await show(full)
    await w.get(id('api')).trigger('click')
    expect(w.get(id('row-GET /api/v1/me/home')).text()).toContain('700ms')
    expect(w.get(id('errors')).text()).toContain('PostgresError')
    expect(w.get(id('errors')).text()).toContain('2 times')
  })

  it('opens the hours of one route with the background jobs beside them', async () => {
    const { w, get } = await show(full)
    const button = w.get(`${id('row-/projects/[code]')} button`)
    await button.trigger('click')
    await flushPromises()
    expect(get).toHaveBeenLastCalledWith('/api/v1/admin/diagnostics/request-times/hours', { query: { route: '/projects/[code]' } })
    expect(button.attributes('aria-expanded')).toBe('true')
    expect(w.get(id('hours-/projects/[code]')).text()).toContain('12.5 min')
    await button.trigger('click')
    expect(w.find(id('hours-/projects/[code]')).exists()).toBe(false)
  })

  it('says when recording is off, when nothing is kept, and when no previous version was recorded', async () => {
    const none = { ...full, current: null, previous: null, routes: [], recentErrors: [] }
    expect((await show(none)).w.get(id('empty')).text()).toContain('Nothing kept yet')
    const off = (await show({ ...none, recording: false })).w
    expect(off.get(id('off')).text()).toMatch(/Recording is off.*Nothing was kept before\./s)
    expect(off.find(id('empty')).exists() || off.find(id('pages')).exists()).toBe(false)
    expect((await show({ ...full, recording: false })).w.get(id('off')).text()).toContain('What was kept before is shown')
    expect((await show({ ...full, previous: null })).w.get(id('versions')).text()).toContain('No previous version was recorded')
  })

  it('says who may see it, and offers a retry on any other failure', async () => {
    expect((await show(Object.assign(new Error('x'), { statusCode: 403 }))).w.find(id('scoped')).exists()).toBe(true)
    expect((await show(Object.assign(new Error('x'), { statusCode: 500 }))).w.get('[data-testid="banner"]').text()).toBe('page and request times')
  })
})
