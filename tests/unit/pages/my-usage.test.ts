// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { defineComponent, reactive, ref, toValue } from 'vue'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import UsagePage from '../../../app/pages/usage/index.vue'
import { monthCube, monthResponse, sessionRow, sessionsResponse, PROJECT_A, PROJECT_B } from '../../helpers/my-usage'
import type { MySessionsResponse } from '../../../shared/schemas/my-month'
import { resolveServerClock } from '../../../shared/reports/clock'
import { useSortMyWork } from '../../../app/composables/useSortMyWork'

interface Setup {
  query?: Record<string, string>
  hash?: string
  month?: unknown
  months?: unknown
  home?: Record<string, unknown> | null
  cost?: unknown
  sort?: unknown
  advice?: unknown
  recap?: unknown
  campaigns?: unknown
  quarantined?: string[]
  sessions?: MySessionsResponse
  changes?: (url: string, body: { items: unknown[] }) => unknown
  failed?: boolean
}

let calls: { url: string; query?: Record<string, unknown>; body?: Record<string, unknown> }[] = []
let reads: string[] = []
let refreshed: string[] = []
let route: { query: Record<string, string>; hash: string; params: Record<string, string> }
let navigate: ReturnType<typeof vi.fn>
let wrapper: VueWrapper | null = null
let sortState: Map<string, ReturnType<typeof ref>>

const stubs = {
  NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
  UiAttributionStallBanner: { props: ['stall'], template: '<div v-if="stall" data-testid="stall" />' },
  UiFetchErrorBanner: true,
  UiEmptyState: { props: ['headline'], template: '<div data-testid="my-consumption-error">{{ headline }}</div>' },
  OverReported: true,
  TagDialogs: { template: '<div data-testid="tag-dialogs" />', methods: { tag() {}, openSession() {}, openProviderDay() {}, openActivity() {} } },
  DayPanel: true,
  AdviceBody: { template: '<div data-testid="advice-body" />' },
  ToolDetails: { props: ['tool'], template: '<div data-testid="tool-details-body">{{ tool }}</div>', methods: { refresh() {} } },
  UsageCounts: { template: '<div data-testid="counts-body" />' },
  Counts: { template: '<div data-testid="counts-body" />' },
  KitDrawer: { props: ['open', 'title'], template: '<aside v-if="open" :data-drawer="title"><slot /></aside>' },
}

async function page(setup: Setup = {}) {
  calls = []
  reads = []
  refreshed = []
  route = reactive({ query: setup.query ?? {}, hash: setup.hash ?? '', params: {} })
  navigate = vi.fn()
  vi.stubGlobal('useSession', () => ({ session: ref({ teammateId: 't1', displayName: 'Priya Nair' }), ensure: async () => {} }))
  vi.stubGlobal('useRoute', () => route)
  vi.stubGlobal('useRouter', () => ({ replace: vi.fn(async (to: { query: Record<string, string> }) => void (route.query = to.query)) }))
  vi.stubGlobal('navigateTo', navigate)
  const shared = new Map<string, ReturnType<typeof ref>>()
  vi.stubGlobal('useState', (key: string, init: () => unknown) => {
    if (!shared.has(key)) shared.set(key, ref(init()))
    return shared.get(key)!
  })
  sortState = shared
  const answer = (url: string, body: unknown, failing = false) => {
    reads.push(url)
    return { data: ref(failing ? null : body), error: ref(failing ? { statusCode: 500 } : null), pending: ref(false), status: ref('success'), refresh: vi.fn(async () => void refreshed.push(url)), execute: vi.fn(async () => {}) }
  }
  vi.stubGlobal('useFetch', (url: string, opts?: { immediate?: boolean }) => {
    if (url === '/api/v1/clock') return { data: ref(resolveServerClock(new Date('2026-08-15T12:00:00Z'))), error: ref(null), refresh: vi.fn() }
    if (url === '/api/v1/me/month') return answer(url, setup.month ?? monthResponse(), setup.failed)
    if (url === '/api/v1/me/recap') return answer(url, setup.recap ?? null)
    if (url === '/api/v1/me/campaigns') return answer(url, setup.campaigns ?? null)
    const res = answer(url, setup.months ?? null)
    if (opts?.immediate === false) reads.pop()
    return res
  })
  vi.stubGlobal('useLazyFetch', (url: string, opts?: { query?: unknown }) => {
    void toValue(opts?.query)
    if (url === '/api/v1/me/home') return answer(url, setup.home ?? null)
    if (url === '/api/v1/me/sort') return answer(url, setup.sort ?? null)
    if (url === '/api/v1/me/insights') return answer(url, setup.advice ?? null)
    return answer(url, setup.cost ?? null, setup.cost === undefined)
  })
  vi.stubGlobal('$fetch', vi.fn(async (url: string, opts?: { query?: Record<string, unknown>; body?: Record<string, unknown> }) => {
    calls.push({ url, query: opts?.query, body: opts?.body })
    if (url === '/api/v1/me/sessions') return setup.sessions ?? sessionsResponse()
    if (url === '/api/v1/me/quarantined-spend') return { sessions: (setup.quarantined ?? []).map((session_id) => ({ session_id })) }
    if (url === '/api/v1/me/projects') return { projects: [PROJECT_A, PROJECT_B].map((p) => ({ id: p.id, code: p.code, display_name: p.name })) }
    if (url === '/api/v1/me/activity-types') return { activity_types: [{ label: 'Feature build' }] }
    if (url === `/api/v1/me/sessions/${sessionRow(1).id}`) return { by_kind: [{ kind: { key: 'feature build', label: 'Feature build' }, usd: '15.00', by: 'person' }, { kind: null, usd: '5.00', by: null }] }
    const body = opts?.body as { items: unknown[] }
    return setup.changes ? setup.changes(url, body) : { changed: body.items, skipped: [] }
  }))
  const Parent = defineComponent({ components: { UsagePage }, template: '<Suspense><UsagePage /></Suspense>' })
  wrapper = mount(Parent, { attachTo: document.body, global: { stubs } })
  await flushPromises()
  return wrapper
}

const sessionReads = () => calls.filter((c) => c.url === '/api/v1/me/sessions')
const listQuery = () => sessionReads().at(-1)?.query
const row = (w: VueWrapper, n: number) => w.get(`[data-testid="session-session-${sessionRow(n).id}"]`)
const total = (w: VueWrapper) => w.get('[data-testid="total"]').text()

async function reach(w: VueWrapper) {
  await w.get('#my-sessions').trigger('focusin')
  await flushPromises()
}

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe('My usage: what is read on load', () => {
  it('reads the month, the list and the small reads, never the heavy /me/usage', async () => {
    const w = await page()
    expect([...new Set([...reads, ...calls.map((c) => c.url)])].sort()).toEqual(['/api/v1/me/campaigns', '/api/v1/me/home', '/api/v1/me/insights', '/api/v1/me/month', '/api/v1/me/real-cost', '/api/v1/me/recap', '/api/v1/me/sessions', '/api/v1/me/sort'])
    expect(w.find('[data-testid="advice-body"]').exists()).toBe(false)
    expect(w.find('[data-testid="counts-body"]').exists()).toBe(false)
  })
})

describe('My usage: the month and its total', () => {
  it('names the last day the amount covers, and compares settled days only', async () => {
    const w = await page()
    expect(w.get('[data-testid="total-strip"] h2').text()).toBe('August, to the 15th, so far')
    expect(total(w)).toBe('$100')
    expect(w.get('[data-testid="comparison"]').text()).toBe('43% more than July by day 14')
  })

  it('says nothing about "so far" once the last day shown has settled', async () => {
    const w = await page({ month: monthResponse({ cube: monthCube({ partial: null }) }) })
    expect(w.get('[data-testid="total-strip"] h2').text()).toBe('August, to the 15th')
  })

  it('compares whole months once the month is over, and says so for a first month', async () => {
    const past = monthResponse({ month: '2026-07', is_current: false, previous: null })
    const w = await page({ query: { month: '2026-07' }, month: past })
    expect(w.get('[data-testid="comparison"]').text()).toBe('My first month')
  })

  it('opens another month by the picker, keeping it in the address', async () => {
    const w = await page()
    await w.get('select[aria-label="Month"]').setValue('2026-06')
    expect(route.query).toEqual({ month: '2026-06' })
    await w.get('button[aria-pressed="false"]').trigger('click')
    expect(route.query).toEqual({ month: 'all' })
  })

  it('an old from/to link inside one month opens that month', async () => {
    await page({ query: { from: '2026-07-02', to: '2026-07-09' } })
    expect(listQuery()).toMatchObject({ month: '2026-07' })
  })

  it('over every month: months as columns, no list, no meters', async () => {
    const cube = monthCube({ axis: 'month', points: ['2026-07', '2026-08'], partial: '2026-08', cells: [[0, 0, 0, 0, 0, 0, 30], [1, 0, 0, 0, 0, 0, 10]] })
    const w = await page({ query: { from: '2026-06-02', to: '2026-07-09' }, months: { today: '2026-08-15', cube } })
    expect(total(w)).toBe('$40')
    expect(w.find('#my-sessions').exists()).toBe(false)
    expect(w.text()).not.toContain('Do I know what')
    expect(sessionReads()).toHaveLength(0)
  })

  it('every month together is at least when this month has a known gap', async () => {
    const cube = monthCube({ axis: 'month', points: ['2026-07', '2026-08'], partial: '2026-08', cells: [[0, 0, 0, 0, 0, 0, 30], [1, 0, 0, 0, 0, 0, 10]] })
    const w = await page({ query: { month: 'all' }, months: { today: '2026-08-15', cube }, home: { own_copilot_usage: true, coverage: { applicable: true, connected: 1, nonConnected: 1, stale: false, denominator: 2 } } })
    expect(total(w)).toContain('$40+')
    expect(w.text()).toContain('Copilot usage may be incomplete')
  })

  it('a failed read says so and shows no figure', async () => {
    const w = await page({ failed: true })
    expect(w.get('[data-testid="my-consumption-error"]').text()).toContain("Couldn't load your usage")
    expect(w.find('[data-testid="total"]').exists()).toBe(false)
  })

  it('offers the money switch only when the two differ', async () => {
    expect((await page()).text()).not.toContain('What it cost')
    wrapper?.unmount()
    const cost = { differs: true, total_usd: '40.00', flat_usd: '40.00', charged_usd: '0.00', at_least: false, licences: [], projects: [] }
    const w = await page({ cost })
    await w.findAll('button').find((b) => b.text() === 'What it cost')!.trigger('click')
    expect(w.get('[data-testid="real-total"]').text()).toBe('$40')
    wrapper?.unmount()
    expect((await page({ cost, query: { view: 'cost' } })).get('[data-testid="real-total"]').text()).toBe('$40')
  })

  it('shows the attribution stall and late figures only when they apply', async () => {
    const quiet = await page()
    for (const id of ['stall', 'strip-notes']) expect(quiet.find(`[data-testid="${id}"]`).exists()).toBe(false)
    wrapper?.unmount()
    const w = await page({ home: { attribution_stall: { since: 'x' }, own_copilot_usage: true, coverage: { applicable: true, connected: 1, nonConnected: 1, stale: false, denominator: 2 } } })
    expect(w.find('[data-testid="stall"]').exists()).toBe(true)
  })

  it('says the allowance ask in one line on the project meter, with who can move it when sorting cannot', async () => {
    const ask = { asked: true, month: '2026-08', allowance_usd: '100.00', open_usd: '220.00', steps: ['tag-items'] }
    const w = await page({ home: { allowance_ask: ask } })
    expect(w.text()).toContain('$120 over my allowance')
    expect(w.find('[data-testid="allowance-ask-for"]').exists()).toBe(false)
    expect(w.find('[data-testid="allowance-ask"]').exists()).toBe(false)
    wrapper?.unmount()
    const join = await page({ home: { allowance_ask: { ...ask, steps: ['ask-to-be-added'] } } })
    expect(join.get('[data-testid="allowance-ask-for"]').text()).toContain('To join a project')
    expect(join.get('[data-testid="allowance-ask-for"] a').attributes('href')).toBe('/projects/request')
    wrapper?.unmount()
    expect((await page({ home: { allowance_ask: { ...ask, month: '2026-07' } } })).text()).not.toContain('over my allowance')
  })

  it('opens the advice, the tool detail and where usage counts only when asked', async () => {
    const w = await page({ campaigns: { campaigns: [{ name: 'Lighter models' }] } })
    await w.get('[data-testid="advice-open"]').trigger('click')
    expect(w.find('[data-testid="advice-body"]').exists()).toBe(true)
    await w.get('[data-testid="charge-open"]').trigger('click')
    expect(w.find('[data-testid="counts-body"]').exists()).toBe(true)
    await w.findAll('button').find((b) => b.text() === 'Tool')!.trigger('click')
    await w.get('[data-testid="tool-details-open"]').trigger('click')
    expect(w.get('[data-testid="tool-details-body"]').text()).toBe('claude')
  })
})

describe('My usage: labelled for me and worth a look', () => {
  const group = { key: 'g', items: [], title: 't', detail: 'd', sessions: 1, days: 1, usd: '1.00', suggested: null }
  const finding = { id: 'turn-churn', severity: 'low', group: 'session-hygiene', headline: 'Your agent turns average 9 iterations.', evidence: { avg_turn_count: 9 }, related_levers: ['R2'], estimated_monthly_savings_usd: null }

  it('counts the groups to check and opens sorting there, and has no row for none', async () => {
    expect((await page({ sort: { check: [] } })).find('[data-testid="labelled-for-me"]').exists()).toBe(false)
    wrapper?.unmount()
    const w = await page({ sort: { check: [group, { ...group, key: 'h' }] } })
    expect(w.get('[data-testid="labelled-for-me"]').text()).toContain('2 groups to check')
    await w.get('[data-testid="labelled-check"]').trigger('click')
    expect(sortState.get('ts:sort-my-work')!.value).toBe('check')
  })

  it('says each finding as the person, with a way into the advice', async () => {
    const w = await page({ advice: { insights: [finding], trials: [] } })
    const found = w.get('[data-testid="advice-turn-churn"]')
    expect(found.text()).toContain('My turns average 9 steps')
    expect(found.text()).not.toContain('Your')
    await found.get('button').trigger('click')
    expect(w.find('[data-testid="advice-body"]').exists()).toBe(true)
  })

  it('has a row for trials, campaigns and last month only when there is one, and names it', async () => {
    const quiet = await page({ advice: { insights: [], trials: [] }, recap: { show: true, first_view: false, month: '2026-07' }, campaigns: { campaigns: [] } })
    expect(quiet.find('[data-testid="advice-running"]').exists()).toBe(false)
    expect(quiet.get('[data-testid="advice-quiet"]').text()).toContain('Nothing stands out')
    wrapper?.unmount()
    const w = await page({
      advice: { insights: [finding], trials: [{ finding_id: 'x', title: 'lighter models for routine work' }] },
      recap: { show: true, first_view: true, month: '2026-07' },
      campaigns: { campaigns: [{ name: 'Cache week' }] },
    })
    const running = w.get('[data-testid="advice-running"]').text()
    expect(running).toContain('My July review is ready')
    expect(running).toContain('I am trying lighter models for routine work. Campaign: Cache week')
  })

  it('for a past month names the biggest sessions from the list', async () => {
    const rows = [1, 2, 3, 4, 5].map((n) => sessionRow(n, { month_usd: String(30 - n), first_day: '2026-07-03', last_day: '2026-07-03' }))
    const w = await page({
      query: { month: '2026-07' },
      month: monthResponse({ month: '2026-07', is_current: false }),
      sessions: sessionsResponse(rows, { total: 9 }),
      advice: { insights: [finding] },
    })
    expect(w.get('[data-testid="past-0"]').text()).toContain('One session was 29% of July')
    expect(w.get('[data-testid="past-1"]').text()).toContain('My five biggest sessions came to $135')
    expect(w.get('[data-testid="past-1"]').text()).toContain('Out of 9.')
    expect(w.find('[data-testid="advice-turn-churn"]').exists()).toBe(false)
  })

  it('Details flags unverified usage, read only when a row is opened', async () => {
    const w = await page({ quarantined: [sessionRow(1).id] })
    expect(calls.some((c) => c.url === '/api/v1/me/quarantined-spend')).toBe(false)
    await row(w, 1).get('button[aria-expanded]').trigger('click')
    await flushPromises()
    expect(row(w, 1).find('[data-testid="unverified"]').exists()).toBe(true)
    await row(w, 2).get('button[aria-expanded]').trigger('click')
    await flushPromises()
    expect(row(w, 2).find('[data-testid="unverified"]').exists()).toBe(false)
  })
})

describe('My usage: do I know what it was for', () => {
  it('shows what is not placed and opens sorting at it', async () => {
    const w = await page()
    expect(w.text()).toContain('Do I know what August was for?')
    expect(w.text()).toContain('$40 in 2 sessions is not')
    await w.findAll('button').find((b) => b.text() === 'Sort it')!.trigger('click')
    expect(sortState.get('ts:sort-my-work')!.value).toBe('project')
    await w.findAll('button').find((b) => b.text() === 'Label it')!.trigger('click')
    expect(sortState.get('ts:sort-my-work')!.value).toBe('kind')
  })

  it('reads the list again when something was sorted there', async () => {
    await page()
    const before = sessionReads().length
    useSortMyWork().sorted()
    await flushPromises()
    expect(sessionReads().length).toBe(before + 1)
  })

  it('never says 100% while something remains', async () => {
    const cube = monthCube({ cells: [[2, 0, 0, 0, 0, 0, 9999], [9, -1, 0, 0, 0, 0, 1]] })
    const w = await page({ month: monthResponse({ cube }) })
    expect(w.get('[aria-label="On a project"]').attributes('aria-valuetext')).toBe('99%')
    expect(w.get('[aria-label="Has a kind of work"]').attributes('aria-valuetext')).toBe('100%')
  })
})

describe('My usage: links into the list', () => {
  it.each([
    [{ query: { from: '2026-06-01', to: '2026-07-31', project: 'ACME-1' } }, { month: '2026-07', project: 'ACME-1' }],
    [{ query: { show: 'no-project' } }, { show: 'no-project' }],
    [{ query: { project: 'ACME-1' } }, { project: 'ACME-1' }],
  ])('%o opens it filtered', async (setup, query) => {
    await page(setup)
    expect(listQuery()).toEqual(query)
  })

  it('the old worklist link opens Sort my work, which lists work of any month', async () => {
    await page({ hash: '#worklist' })
    expect(sortState.get('ts:sort-my-work')!.value).toBe('project')
  })

  it('the old team link leads to Reporting, and the default project link opens where usage counts', async () => {
    await page({ hash: '#my-team' })
    expect(navigate).toHaveBeenCalledWith('/reporting#my-team', { replace: true })
    wrapper?.unmount()
    const w = await page({ hash: '#default-project' })
    expect(w.find('[data-testid="counts-body"]').exists()).toBe(true)
  })

  it('"See these sessions" sets the filter for the row picked in the chart', async () => {
    const w = await page()
    await w.get('[data-testid="see-sessions"]').trigger('click')
    await flushPromises()
    expect(listQuery()).toEqual({ project: 'ACME-1' })
  })
})

describe('My usage: the session list', () => {
  it('searches after a pause, filters, sorts and counts by chip', async () => {
    const w = await page()
    await w.get('input[type="search"]').setValue('acme')
    expect(sessionReads()).toHaveLength(1)
    await new Promise((r) => setTimeout(r, 300))
    expect(listQuery()).toEqual({ q: 'acme' })
    await w.get('[data-testid="clear-filters"]').trigger('click')
    await w.get('select[aria-label="Order"]').setValue('newest')
    await w.get('select[aria-label="When"]').setValue('8-14')
    await flushPromises()
    expect(listQuery()).toEqual({ sort: 'newest', from_day: '8', to_day: '14' })
    expect(w.get('[data-testid="chip-no-project"]').text()).toContain('2')
  })

  it('shows more from where the list ends', async () => {
    const w = await page({ sessions: sessionsResponse([sessionRow(1)], { total: 3 }) })
    expect(w.get('[data-testid="sessions-shown"]').text()).toBe('Showing 1 of 3')
    await w.get('[data-testid="show-more"]').trigger('click')
    expect(listQuery()).toEqual({ offset: 1 })
  })

  it('says the filtered total is at least when some of it has no price', async () => {
    const w = await page({ query: { project: 'ACME-1' }, sessions: sessionsResponse([sessionRow(1)], { total: 1, at_least: true }) })
    expect(w.get('[data-testid="sessions-shown"]').text()).toContain('at least $')
  })

  it('after a change, the next page starts early enough to skip nothing that moved up', async () => {
    const w = await page({ query: { show: 'no-project' }, sessions: sessionsResponse([sessionRow(1), sessionRow(2)], { total: 5 }) })
    await reach(w)
    await row(w, 1).get('select').setValue(PROJECT_B.code)
    await flushPromises()
    await w.get('[data-testid="show-more"]').trigger('click')
    expect(listQuery()).toMatchObject({ show: 'no-project', offset: 1 })
  })

  it('reads the month again once the person pauses, so the moved figures end exact', async () => {
    const w = await page()
    await reach(w)
    expect(refreshed).not.toContain('/api/v1/me/month')
    await row(w, 1).get('select').setValue(PROJECT_B.code)
    await flushPromises()
    await new Promise((r) => setTimeout(r, 1700))
    expect(refreshed).toContain('/api/v1/me/month')
  })

  it('moving a session changes the row, the chart and the count without reading the month again, and keeps the control', async () => {
    const w = await page()
    await reach(w)
    const monthReads = reads.filter((u) => u === '/api/v1/me/month').length
    const select = row(w, 1).get('select')
    ;(select.element as HTMLSelectElement).focus()
    await select.setValue(PROJECT_B.code)
    await flushPromises()
    expect(calls.at(-1)).toMatchObject({ url: '/api/v1/me/sessions/changes', body: { items: [{ source: 'session', id: sessionRow(1).id }], set: { project_id: PROJECT_B.id } } })
    expect(document.activeElement).toBe(select.element)
    expect(w.get('[data-testid="change-notice"]').text()).toContain('1 session changed.')
    expect(w.get('[data-testid="chip-no-project"]').text()).toContain('1')
    expect(w.text()).toContain('Beta Portal')
    expect(total(w)).toBe('$100')
    expect(w.text()).toContain('$20 in 1 session is not')
    expect(reads.filter((u) => u === '/api/v1/me/month')).toHaveLength(monthReads)
    expect(sessionReads()).toHaveLength(1)
  })

  it('undo names only the sessions, and puts the row and the chart back', async () => {
    const w = await page()
    await reach(w)
    await row(w, 1).get('select').setValue(PROJECT_B.code)
    await flushPromises()
    await w.get('[data-testid="undo-all"]').trigger('click')
    await flushPromises()
    expect(calls.at(-1)).toMatchObject({ url: '/api/v1/me/sessions/changes/undo', body: { items: [{ source: 'session', id: sessionRow(1).id }] } })
    expect(Object.keys(calls.at(-1)!.body!)).toEqual(['items'])
    expect((row(w, 1).get('select').element as HTMLSelectElement).value).toBe('')
    expect(w.text()).toContain('$40 in 2 sessions is not')
  })

  it('names what was not changed and why, and puts the select back', async () => {
    const w = await page({ changes: (_url, body) => ({ changed: [], skipped: body.items.map((i) => ({ ...(i as object), reason: 'ended-project' })) }) })
    await reach(w)
    await row(w, 1).get('select').setValue(PROJECT_B.code)
    await flushPromises()
    expect(w.get('[data-testid="change-notice"]').text()).toContain('1 not changed. 10 Aug Claude, $20: the project has ended.')
    expect((row(w, 1).get('select').element as HTMLSelectElement).value).toBe('')
  })

  it('changes several ticked sessions at once', async () => {
    const w = await page()
    await reach(w)
    for (const n of [1, 2]) await row(w, n).get('input[type="checkbox"]').setValue(true)
    expect(w.get('[data-testid="bulk-bar"]').text()).toContain('2 chosen, $40')
    await w.get('[data-testid="bulk-bar"] select[aria-label="Say what it was for"]').setValue('feature build')
    await w.get('[data-testid="bulk-apply"]').trigger('click')
    await flushPromises()
    expect(calls.at(-1)).toMatchObject({ body: { set: { kind: 'Feature build' } } })
    expect((calls.at(-1)!.body!.items as unknown[])).toHaveLength(2)
    expect(w.find('[data-testid="bulk-bar"]').exists()).toBe(false)
  })

  it('a locked row says why and cannot be ticked or changed', async () => {
    const w = await page({ sessions: sessionsResponse([sessionRow(1, { locked: 'archived' })]) })
    expect(row(w, 1).get('input[type="checkbox"]').attributes('disabled')).toBeDefined()
    expect(row(w, 1).get('select').attributes('disabled')).toBeDefined()
    await row(w, 1).find('button[aria-expanded]').trigger('click')
    expect(row(w, 1).text()).toContain('That day is archived')
  })

  it('Details says who placed it, the whole session cost, and lets the labels be confirmed', async () => {
    const placed = sessionRow(1, { project: PROJECT_A, project_by: 'repo', full_usd: '35.00' })
    const w = await page({ sessions: sessionsResponse([placed]) })
    await row(w, 1).find('button[aria-expanded]').trigger('click')
    const details = w.get('[data-testid="session-details"]').text()
    expect(details).toContain('From the repo')
    expect(details).toContain('$35, $20 of it in this month')
    await w.get('[data-testid="confirm-labels"]').trigger('click')
    await flushPromises()
    expect(calls.at(-1)).toMatchObject({ body: { set: { checked: true } } })
    expect(w.text()).toContain('Checked by me')
  })

  it('Details splits a session of several kinds by kind, read when opened', async () => {
    const w = await page({ sessions: sessionsResponse([sessionRow(1, { several_kinds: true })]) })
    expect(calls.some((c) => c.url.endsWith(sessionRow(1).id))).toBe(false)
    await row(w, 1).get('button[aria-expanded]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="kind-split"]').text()).toContain('Feature build $15, I chose it')
  })

  it('usage with no price reads "or more", and no usage at all says so', async () => {
    const w = await page({ month: monthResponse({ cube: monthCube({ unpriced_tools: [0] }) }), sessions: sessionsResponse([]) })
    expect(total(w)).toContain('or more')
    expect(w.get('[data-testid="sessions-empty"]').text()).toBe('Nothing recorded yet.')
  })
})
