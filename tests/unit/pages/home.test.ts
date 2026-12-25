// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { defineComponent, isRef, ref, type Ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import HomePage from '../../../app/pages/index.vue'
import { useSortMyWork } from '../../../app/composables/useSortMyWork'
import UiFreshness from '../../../app/components/ui/Freshness.vue'
import { stubServerClock } from '../../helpers/server-clock'
import { monthOf, partOf, type CellSpec } from '../../helpers/home-month'

const DAY = 14
const DAYS_IN_MONTH = 30

const PROJECTS = () => [
  partOf('apac-internal', 'APAC Internal Projects', 362.03, 1000),
  partOf('tokenscope', 'TokenScope Support', 358.46, 1000, { role: 'manager' }),
  partOf('scholarship', 'Foundation Scholarship Portal', 101.71, 500),
]

const CELLS: CellSpec[] = [
  { project: 'apac-internal', usd: 362.03 },
  { project: 'tokenscope', usd: 358.46, day: 3 },
  { project: 'scholarship', usd: 101.71, tool: 'github-copilot', day: 5 },
  { project: null, usd: 144.95, day: 6 },
]

type Deep = Record<string, unknown>

const baseFixture = () => ({
  month_to_date: '2026-11',
  total_cost_usd: '822.20',
  buckets: [] as Deep[],
  unallocated: {
    total_cost_usd: '144.95',
    untagged_cost_usd: '38.07',
    needs_tagging_count: 2,
    needs_tagging_sessions: 2,
    needs_tagging_days: 0,
    soft_cap_usd: '100.00',
  },
  freshness_minutes_ago: 1,
  headline: {
    month: '2026-11',
    run_rate: { days_elapsed: DAY, days_in_month: DAYS_IN_MONTH },
    quota: { total_usd: '3100.00' },
  },
  has_ever_emitted: true,
  projects: PROJECTS(),
  real_cost: { differs: false, total_usd: '0.00', at_least: false },
})

const LINK = { props: ['to'], template: '<a :href="to"><slot /></a>' }

const STUBS: Record<string, unknown> = {
  UiFetchErrorBanner: true,
  UiAttributionStallBanner: true,
  UiFreshness,
  NuxtLink: LINK,
  Icon: true,
  SessionDetailDrawer: true,
  ActivityDetailDrawer: true,
  ProviderDayDetailDrawer: true,
  ConnectClientDialog: true,
  RecapCard: { template: '<div data-testid="recap-card-stub" />' },
  RecapLine: { emits: ['expand'], template: '<button data-testid="recap-line-stub" @click="$emit(`expand`)" />' },
}

const FORMAT_MOCKS = {
  fmtUsd: (n: number | string | null | undefined) =>
    n == null || n === '' || !Number.isFinite(Number(n))
      ? '—'
      : `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
  fmtTokens: (n: number) => String(n),
  fmtTimeAgo: () => 'just now',
  clientMeta: () => ({ name: 'Claude Code', icon: 'logos:claude-icon' }),
  apiErrorDetail: (_e: unknown, fallback: string) => fallback,
}

let sentQuery: unknown
let onVisible: () => unknown = () => {}
const refreshed: string[] = []

interface Lazy { data?: unknown; status?: 'success' | 'pending' | 'error'; live?: Record<string, unknown> }

let cookie = ref<string | null>(null)

async function mountPage(patch: (f: Deep) => void = () => {}, reads: Record<string, unknown> = {}, lazy: Record<string, Lazy> = {}, hash = '', cells: CellSpec[] = CELLS) {
  vi.stubGlobal('useCookie', () => cookie)
  const states = new Map<string, Ref<unknown>>()
  vi.stubGlobal('useState', (k: string, init?: () => unknown) => states.get(k) ?? states.set(k, ref(init?.())).get(k)!)
  for (const [k, v] of Object.entries(FORMAT_MOCKS)) vi.stubGlobal(k, v)
  vi.stubGlobal('useSession', () => ({
    session: ref({ teammateId: 't1', displayName: 'Priya Nair' }),
    ensure: async () => {},
  }))
  vi.stubGlobal('useRefreshOnVisible', (fn: () => unknown) => { onVisible = fn })
  refreshed.length = 0
  vi.stubGlobal('useRoute', () => ({ params: {}, query: {}, hash }))
  const navigate = vi.fn()
  vi.stubGlobal('navigateTo', navigate)
  stubServerClock('2026-11-11T10:00:00Z')
  const fixture = baseFixture() as unknown as Deep
  const lazyReads: Record<string, Lazy> = {
    '/api/v1/me/inbox?ack_state=unread&limit=1': { data: { items: [], total: 0 } },
    '/api/v1/me/instances': { data: { instances: [] } },
    ...lazy,
  }
  vi.stubGlobal('useLazyFetch', (url: string) => {
    const r = lazyReads[url]
    if (r?.live) return r.live
    const status = r?.status ?? (r ? 'success' : 'error')
    return { data: ref(r?.data ?? null), error: ref(status === 'error' ? { statusCode: 404 } : null), status: ref(status), refresh: async () => { refreshed.push(url) } }
  })
  patch(fixture)
  sentQuery = undefined
  const month = monthOf(cells)
  vi.stubGlobal('useFetch', (url: string, opts?: { query?: unknown; default?: () => unknown }) => {
    const isHome = url === '/api/v1/me/home'
    if (isHome) sentQuery = opts?.query
    return {
      data: isHome ? ref(fixture) : url === '/api/v1/me/month' ? ref(month) : isRef(reads[url]) ? reads[url] : ref(url in reads ? reads[url] : (opts?.default?.() ?? {})),
      refresh: vi.fn(async () => { refreshed.push(url) }),
      pending: ref(false),
      status: ref('success'),
      error: ref(null),
    }
  })
  const Parent = defineComponent({
    components: { HomePage },
    template: '<Suspense><HomePage /></Suspense>',
  })
  const w = mount(Parent, { global: { stubs: STUBS, mocks: FORMAT_MOCKS, components: { NuxtLink: LINK }, directives: {} } })
  await flushPromises()
  return Object.assign(w, { navigate })
}

type Page = Awaited<ReturnType<typeof mountPage>>
const said = (w: Page, id: string) => w.get(`[data-testid="${id}"]`).text().replace(/\s+/g, ' ')
const budgetCard = (w: Page) => said(w, 'my-budget')
const needs = (w: Page) => w.get('[data-testid="needs-you"]').text()
const suggestions = (w: Page) => w.findAll('[data-testid^="suggestion-"]').map((s) => s.attributes('data-testid')!.slice('suggestion-'.length))

afterEach(() => {
  vi.unstubAllGlobals()
  cookie = ref<string | null>(null)
})

// why(invariant): nothing for a suggestion to say, so "Nothing needs me" can be.
const quiet = (f: Deep) => {
  f.allowance_ask = { asked: false, allowance_usd: '100.00', open_usd: '0.00', steps: [] }
  f.coverage = { applicable: false, denominator: null, connected: 0, nonConnected: 0, stale: false }
  Object.assign(f.unallocated as Deep, { untagged_cost_usd: '0.00', needs_tagging_count: 0, needs_tagging_sessions: 0 })
}
const calm: CellSpec[] = CELLS.filter((c) => c.project !== null)

const page = (patch: (f: Deep) => void = () => {}, lazy: Record<string, Lazy> = {}, cells: CellSpec[] = calm) =>
  mountPage((f) => {
    quiet(f)
    patch(f)
  }, {}, lazy, '', cells)

const device = (over: Deep = {}) => ({
  instance_id: '77d7c923-0000-4000-8000-000000000001', tool: 'claude-code', display_name: 'laptop',
  last_emission: '2026-11-05T01:00:00Z', revoked: false, state: 'cannot-send', ...over,
})
const devices = (...instances: Deep[]) => ({ '/api/v1/me/instances': { data: { instances } } })
const INBOX = '/api/v1/me/inbox?ack_state=unread&limit=1'

describe('Home: my budget', () => {
  it('says my month and my total, projects plus what is on none, once', async () => {
    const w = await page()
    expect(budgetCard(w)).toContain('My budget, November')
    expect(budgetCard(w)).toContain('$967')
    expect(budgetCard(w)).toContain('left')
    const scalars = w.findAll('[data-mtd-scalar]')
    expect(scalars).toHaveLength(1)
    expect(scalars[0]!.attributes('data-mtd-scalar')).toBe('usage')
    expect(sentQuery).toBeUndefined()
    expect(w.findAll('h1').map((h) => h.text())).toEqual(['Hello Priya.'])
  })

  it('the total moves with what is on no project', async () => {
    const w = await page((f) => {
      ;(f.unallocated as Deep).total_cost_usd = '244.95'
    })
    expect(budgetCard(w)).toContain('$1,067')
  })

  it('a total that may be missing something is the floor, and says "at least"', async () => {
    const w = await page((f) => {
      f.total_floor_usd = '862.20'
      Object.assign(f.unallocated as Deep, { total_cost_usd: '40.01', at_least_usd: '40.00' })
    })
    expect(budgetCard(w)).toContain('$862')
    expect(w.get('[data-testid="my-budget"]').html()).toContain('or more')
    expect(budgetCard(w)).not.toContain('Month end')
  })

  it('shows the real cost only when it differs, and then names the figure above as full price', async () => {
    expect((await page()).find('[data-testid="real-cost"]').exists()).toBe(false)
    const w = await page((f) => {
      f.real_cost = { differs: true, total_usd: '247.00', at_least: false }
    })
    expect(said(w, 'real-cost')).toMatch(/What it really cost ?\$247/)
    expect(w.get('[data-testid="real-cost"]').attributes('href')).toBe('/usage?view=cost')
    expect(budgetCard(w)).toContain('at full price')
  })

  it('reads what the real cost is made of only when the person points at it', async () => {
    const fetch = vi.fn(async () => ({ licences: [{ key: 'claude', label: 'Claude', how: '$200 a month, whatever I use', cost_usd: '200.00' }] }))
    vi.stubGlobal('$fetch', fetch)
    const w = await page((f) => {
      f.real_cost = { differs: true, total_usd: '200.00', at_least: false }
    })
    expect(fetch).not.toHaveBeenCalledWith('/api/v1/me/real-cost', expect.anything())
    await w.get('[data-testid="real-cost"]').trigger('focusin')
    await flushPromises()
    expect(fetch).toHaveBeenCalledWith('/api/v1/me/real-cost', { query: { month: '2026-11' } })
    expect(said(w, 'real-cost-make-up')).toContain('$200 a month, whatever I use')
  })

  it('shows what is on no project against the allowance, and no bar when some of it has no price', async () => {
    const firm = said(await page(), 'without-project')
    expect(firm).toContain('Without a project')
    expect(firm).toContain('Allowance $100')
    const floor = await page((f) => {
      Object.assign(f.unallocated as Deep, { total_cost_usd: '40.01', at_least_usd: '40.00' })
    })
    expect(said(floor, 'without-project')).toContain('allowance $100')
    expect(floor.get('[data-testid="without-project"]').find('[role="img"]').exists()).toBe(false)
  })

  it('usage on no project with no price at all is "No price yet", never $0', async () => {
    const w = await page((f) => {
      Object.assign(f.unallocated as Deep, { total_cost_usd: '0.00', at_least_usd: '0.00' })
    })
    expect(said(w, 'without-project')).toContain('No price yet')
    expect(said(w, 'without-project')).not.toContain('$0 ')
  })

  it.each([['0'], ['0.00'], [undefined]])('with an allowance of %s, shows the name and the amount alone', async (cap) => {
    const w = await page((f) => {
      ;(f.unallocated as Deep).soft_cap_usd = cap
    })
    expect(said(w, 'without-project')).toBe('Without a project$145')
  })

  it('says over the allowance with nothing to do as a quiet line, and then not "Nothing needs me"', async () => {
    const w = await page((f) => {
      f.allowance_ask = { asked: false, allowance_usd: '100.00', open_usd: '144.95', steps: [] }
    })
    const line = w.get('[data-testid="over-allowance-quiet"]')
    expect(line.text()).toBe("Over the allowance. There's nothing I need to do.")
    expect(line.find('a, button').exists()).toBe(false)
    expect(needs(w)).not.toContain('Nothing needs me')
  })
})

describe('Home: nothing is said that is not known', () => {
  it('says "Nothing needs me" once every source has answered and none has anything, in a region that was already there', async () => {
    const waiting = await page(() => {}, { '/api/v1/me/instances': { status: 'pending' } })
    expect(waiting.get('[data-testid="needs-you"]').attributes('role')).toBe('status')
    expect(needs(waiting)).toBe('')
    expect(needs(await page())).toBe('Nothing needs me.')
  })

  it.each([
    ['the inbox has not answered', () => {}, { [INBOX]: { status: 'pending' as const } }],
    ['the tools check failed', () => {}, { '/api/v1/me/instances': { status: 'error' as const } }],
    ['usage is arriving late', (f: Deep) => { f.attribution_stall = { since: '2026-11-10', sessions: 1 } }, {}],
    ['the late check failed', (f: Deep) => { f.attribution_stall = { readFailed: true } }, {}],
    ['a price is missing', (f: Deep) => { f.codex = { pricing: 'rate-unavailable' } }, {}],
    ['the allowance answer is missing', (f: Deep) => { f.allowance_ask = null }, {}],
  ])('never says it while %s', async (_n, patch, lazy) => {
    expect((await page(patch, lazy)).text()).not.toContain('Nothing needs me')
  })

  it.each([
    ['not sent', undefined],
    ['not read', { applicable: false, denominator: null, connected: 0, stale: false, readFailed: true }],
    ['incomplete', { applicable: true, denominator: 2, connected: 1, stale: false }],
    ['unknown', { applicable: true, denominator: null, connected: 1, stale: true }],
  ])('Copilot coverage %s: "at least" and the line, only for someone with Copilot usage of their own', async (_n, coverage) => {
    const at = (own: boolean) => page((f) => {
      f.coverage = coverage
      f.own_copilot_usage = own
    })
    const theirs = await at(true)
    expect(theirs.get('[data-testid="my-budget"]').html()).toContain('or more')
    expect(theirs.find('[data-testid="me-copilot-coverage"]').exists()).toBe(true)
    expect(needs(theirs)).not.toContain('Nothing needs me')
    const other = await at(false)
    expect(other.find('[data-testid="me-copilot-coverage"]').exists()).toBe(false)
    expect(needs(other)).toBe('Nothing needs me.')
  })

  it('names the provider whose figures are late', async () => {
    const w = await page((f) => {
      f.late_feeds = [{ name: 'GitHub Copilot', days: 2 }]
    })
    expect(said(w, 'late-feeds')).toBe("GitHub Copilot's figures are 2 days late. There's nothing for me to do.")
    expect(w.get('[data-testid="my-budget"]').html()).toContain('or more')
    expect((await page()).find('[data-testid="late-feeds"]').exists()).toBe(false)
  })

  it('a tool that stopped with nothing recorded this month never reads "at least $0"', async () => {
    const w = await page((f) => {
      f.total_cost_usd = '0.00'
      ;(f.unallocated as Deep).total_cost_usd = '0.00'
      f.projects = []
    }, devices(device()), [])
    expect(said(w, 'my-budget')).toContain('Nothing recorded in November yet.')
    expect(w.get('[data-testid="my-budget"]').text()).not.toContain('$0')
  })
})

describe('Home: what I can do', () => {
  it('puts money without a project to be sorted, with the amount and one action', async () => {
    const w = await mountPage()
    expect(suggestions(w)).toEqual(['no-project'])
    expect(said(w, 'suggestion-no-project')).toContain('Put $38 on a project')
  })

  it('says being over the allowance as one suggestion when the server asks', async () => {
    const w = await mountPage((f) => {
      f.allowance_ask = { asked: true, open_usd: '107.00', allowance_usd: '100.00', steps: ['default-project', 'tag-items'] }
    })
    expect(suggestions(w)).toEqual(['no-project'])
    expect(said(w, 'suggestion-no-project')).toBe('$107 is on no project, $7.00 over my allowanceSort it')
  })

  it('has "Sort my work" whether or not there is anything to suggest', async () => {
    expect((await page()).find('[data-testid="sort-my-work"]').exists()).toBe(true)
  })

  it('says a waiting inbox item once: as a suggestion, or as a quiet line when three others come first', async () => {
    const one = await page(() => {}, { [INBOX]: { data: { items: [], total: 1 } } })
    expect(suggestions(one)).toEqual(['waiting'])
    expect(one.find('[data-testid="inbox-waiting"]').exists()).toBe(false)
    const full = await mountPage((f) => {
      f.projects = [partOf('apac-internal', 'APAC Internal Projects', 1200, 1000)]
    }, {}, { [INBOX]: { data: { items: [], total: 1 } }, ...devices(device()) })
    expect(suggestions(full)).toEqual(['over', 'no-project', 'stopped'])
    expect(said(full, 'inbox-waiting')).toContain('1 thing is waiting')
  })

  it('gives each stopped tool its own last whole day, across a month too', async () => {
    const second = device({ instance_id: '9a1e0000-0000-4000-8000-000000000002', last_emission: '2026-11-01T01:00:00Z' })
    const w = await page(() => {}, devices(device(), second))
    expect(said(w, 'suggestion-stopped')).toContain('2 tools stopped sending')
    expect(said(w, 'suggestion-stopped')).toContain('run to 4 Nov')
    expect(said(w, 'suggestion-stopped')).toContain('run to 31 Oct')
    expect(w.get('[data-testid="my-budget"]').html()).toContain('or more')
  })

  it.each([
    ['sending', {}], ['idle', {}], ['not-in-use', {}], ['revoked', { revoked: true }], ['cannot-send', { revoked: true }],
  ])('a device that is %s (%j) raises nothing and leaves the total firm', async (state, over) => {
    const w = await page(() => {}, devices(device({ state, ...over })))
    expect(suggestions(w)).toEqual([])
    expect(w.get('[data-testid="my-budget"]').html()).not.toContain('or more')
  })

  it('says it could not check the tools, announces it, and Try again repeats that read until it answers', async () => {
    const line = '[data-testid="tools-check-failed"]'
    expect((await page()).find(line).exists()).toBe(false)
    const read = { status: ref('error'), error: ref<unknown>({ statusCode: 500 }), data: ref<unknown>(null) }
    let settle = () => {}
    const refresh = vi.fn(() => new Promise<void>((done) => (settle = done)))
    const w = await page(() => {}, { '/api/v1/me/instances': { live: { ...read, refresh } } })
    expect(w.get(`${line} [role="alert"]`).text()).toBe("Couldn't check my tools.")
    const again = w.get('[data-testid="tools-check-again"]')
    await again.trigger('click')
    await again.trigger('click')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(w.get(`${line} [role="alert"]`).text()).toBe('Checking my tools…')
    Object.assign(read.status, { value: 'success' })
    read.error.value = null
    read.data.value = { instances: [] }
    settle()
    await flushPromises()
    expect(w.find(line).exists()).toBe(false)
    expect(needs(w)).toBe('Nothing needs me.')
  })

  it('asks for the stopped tools and the inbox again too when the person comes back to the tab', async () => {
    await page()
    await onVisible()
    expect(refreshed).toEqual(expect.arrayContaining(['/api/v1/me/instances', INBOX]))
  })
})

describe('Home: my projects and my tools', () => {
  it('shows each project with my part, and says who I manage', async () => {
    const w = await page()
    expect(w.findAll('[data-testid^="project-page-"]')).toHaveLength(3)
    expect(said(w, 'project-tokenscope')).toContain('I manage')
    expect(said(w, 'project-scholarship')).toMatch(/\$102 ?of \$500/)
    expect(said(w, 'by-tool')).toContain('Claude')
  })

  it('treats projects the server does not send as absent, and an empty list as none', async () => {
    const absent = await page((f) => {
      delete f.projects
    })
    expect(absent.find('[data-testid="my-projects"]').exists()).toBe(false)
    const none = await page((f) => {
      f.projects = []
    })
    expect(said(none, 'no-projects')).toContain('not on a project yet')
    expect(none.get('[data-testid="no-projects"] a').attributes('href')).toBe('/projects/request')
  })

  it('offers the team line only to a person who has a team', async () => {
    expect((await page()).find('[data-testid="my-team-line"]').exists()).toBe(false)
    const w = await page(() => {}, { '/api/v1/me/reporting-lines': { data: { hasReports: true } } })
    expect(w.get('[data-testid="my-team-line"]').attributes('href')).toBe('/reporting#my-team')
  })

  it('reads the month again when something was sorted in Sort my work', async () => {
    await mountPage()
    refreshed.length = 0
    useSortMyWork().sorted()
    await flushPromises()
    expect(refreshed).toEqual(expect.arrayContaining(['/api/v1/me/home', '/api/v1/me/month']))
  })

  it('sends an old /#worklist link to the list on My usage', async () => {
    expect((await mountPage(() => {}, {}, {}, '#worklist')).navigate).toHaveBeenCalledWith('/usage#worklist', { replace: true })
    expect((await mountPage()).navigate).not.toHaveBeenCalled()
  })

  it('says which day a default project counts from, in the month it was set, and who assigned the reader', async () => {
    const shares = [{ projectId: 'p', projectName: 'Harbour', pct: 100, projectEnded: false }]
    const w = await page(() => {}, {
      '/api/v1/me/default-project': { data: { defaults: [{ tool: '*', fromDay: '2026-11-09', shares }], choices: [] } },
      '/api/v1/me/assignments': { data: { assignments: [{ id: 'a1', shares, by: 'Noah', fromDay: '2026-11-01', toDay: null, viaUnit: null, tools: null }], earliestDay: '2026-09-01' } },
    })
    expect(said(w, 'default-set-line')).toContain('From 9 Nov, new usage I do not tag goes to Harbour.')
    expect(said(w, 'assignment-line')).toContain('Noah put my AI usage on Harbour')
  })

  it('names the tool a default is for, so two defaults never claim the same usage', async () => {
    const shares = (projectName: string) => [{ projectId: projectName, projectName, pct: 100, projectEnded: false }]
    const w = await page(() => {}, {
      '/api/v1/me/default-project': {
        data: { defaults: [{ tool: '*', fromDay: '2026-11-09', shares: shares('Harbour') }, { tool: 'codex', fromDay: '2026-11-10', shares: shares('Atlas') }], choices: [] },
      },
    })
    expect(w.findAll('[data-testid="default-set-line"]').map((l) => l.text())).toEqual([
      'From 9 Nov, new usage I do not tag in my other tools goes to Harbour. Earlier days do not move.',
      'From 10 Nov, new OpenAI Codex usage I do not tag goes to Atlas. Earlier days do not move.',
    ])
  })
})

describe('Home: the first day', () => {
  const nothing = (f: Deep) => {
    f.has_ever_emitted = false
    f.total_cost_usd = '0.00'
    ;(f.unallocated as Deep).total_cost_usd = '0.00'
    f.projects = []
  }

  it('shows large connect buttons and what happens next, and no empty charts', async () => {
    const w = await page(nothing, {}, [])
    expect(said(w, 'first-day')).toContain('Connect a tool and my usage shows here by itself.')
    expect(w.findAll('[data-testid="connect-buttons"]')).toHaveLength(1)
    for (const gone of ['my-budget', 'month-compare', 'my-projects', 'by-tool', 'suggestions']) {
      expect(w.find(`[data-testid="${gone}"]`).exists(), gone).toBe(false)
    }
  })

  it('an established emitter never sees it', async () => {
    expect((await page()).find('[data-testid="first-day"]').exists()).toBe(false)
  })

  it('a Copilot-only teammate is shown the usage we can see, and what is missing', async () => {
    const w = await page((f) => {
      f.has_ever_emitted = false
    })
    expect(w.find('[data-testid="first-day"]').exists()).toBe(false)
    expect(said(w, 'provider-only')).toContain('nothing is sent from my machine yet')
  })

  it.each([
    ['only on no project', () => {}],
    ['all unpriced', (f: Deep) => { Object.assign(f.unallocated as Deep, { total_cost_usd: '0.00', at_least_usd: '0.00' }) }],
    ['only late', (f: Deep) => { (f.unallocated as Deep).total_cost_usd = '0.00'; f.late_feeds = [{ name: 'GitHub Copilot', days: 2 }] }],
  ])('someone whose provider usage is %s is never treated as new', async (_n, patch) => {
    const w = await page((f) => {
      f.has_ever_emitted = false
      f.total_cost_usd = '0.00'
      f.projects = []
      patch(f)
    })
    expect(w.find('[data-testid="first-day"]').exists()).toBe(false)
  })

  it('an unanswered signal is not emptiness', async () => {
    const w = await page((f) => {
      nothing(f)
      delete f.has_ever_emitted
    }, {}, [])
    expect(w.find('[data-testid="first-day"]').exists()).toBe(false)
  })
})

describe('over-emission flags (#617)', () => {
  it('reads the day as "10 Nov" and the sentence without an em dash', async () => {
    const flag = { id: 'f1', day: '2026-11-10', tool: 'claude-code', otel_usd: '12.00', api_usd: '9.00', over_usd: '3.00', sessions: [] }
    const w = await mountPage(() => {}, { '/api/v1/me/over-emission': { flags: [flag] } })
    const text = w.find('[data-testid="over-emission-flag-f1"]').text().replace(/\s+/g, ' ')
    expect(text).toContain('10 Nov: my tools reported $12.00 and the provider bill is $9.00, so $3.00 is uncorroborated.')
    expect(text).not.toContain('2026-11-10')
    expect(text).not.toContain('—')
  })
})

describe('Home: freshness', () => {
  it('keeps the freshness line, and hides it for a person who never sent device usage (issue 892)', async () => {
    const w = await mountPage()
    expect(w.get('[data-testid="freshness"]').text()).toContain('Updated 1 min ago')
    const never = await mountPage((f) => {
      f.has_ever_emitted = false
      f.freshness_minutes_ago = null
    })
    expect(never.find('[data-testid="freshness"]').exists()).toBe(false)
  })

  it('keeps it when the emission signal is unanswered, and shows a stale one as stale', async () => {
    const w = await mountPage((f) => {
      delete f.has_ever_emitted
      f.freshness_minutes_ago = 32 * 60
    })
    expect(w.get('[data-testid="freshness"]').attributes('data-tier')).toBe('stale')
  })

  it('does not hedge the figure', async () => {
    const text = (await mountPage()).text().toLowerCase()
    for (const hedge of ['notional', 'not real spend', 'hypothetical', 'does not count']) expect(text).not.toContain(hedge)
  })
})

describe("Home: last month's review", () => {
  const shown = (firstView: boolean) => ({
    show: true, month: '2026-10', previous_month: '2026-09', first_view: firstView, total_usd: '10.00',
    previous_total_usd: null, change_pct: null, thin: true, habits: [], tone: 'first', sentence: 'I spent $10 on AI tools.', experiments: [],
  })
  async function mountWithRecap(recap: Ref<unknown>) {
    const posts: Array<[string, unknown]> = []
    vi.stubGlobal('$fetch', vi.fn(async (url: string, opts?: { body?: unknown }) => { if (url !== '/api/v1/me/usage/tool') posts.push([url, opts?.body]); return {} }))
    const w = await mountPage(() => {}, { '/api/v1/me/recap': recap })
    return { w, posts }
  }

  it('a first visit shows the full review, records seen once, and stays open after a refresh', async () => {
    const recap = ref<unknown>(shown(true))
    const { w, posts } = await mountWithRecap(recap)
    expect(w.find('[data-testid="recap-card-stub"]').exists()).toBe(true)
    expect(posts).toEqual([['/api/v1/me/recap/seen', { month: '2026-10' }]])
    recap.value = shown(false)
    await flushPromises()
    expect(w.find('[data-testid="recap-card-stub"]').exists()).toBe(true)
    expect(posts).toHaveLength(1)
  })

  it('a later visit shows one line, and Show the review opens it', async () => {
    const { w, posts } = await mountWithRecap(ref<unknown>(shown(false)))
    expect(w.find('[data-testid="recap-card-stub"]').exists()).toBe(false)
    expect(posts).toEqual([])
    await w.get('[data-testid="recap-line-stub"]').trigger('click')
    expect(w.find('[data-testid="recap-card-stub"]').exists()).toBe(true)
  })
})
