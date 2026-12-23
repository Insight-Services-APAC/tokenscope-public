// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { defineComponent, isRef, ref, type Ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import HomePage from '../../../app/pages/index.vue'
import LensDisclosure from '../../../app/components/me/LensDisclosure.vue'
import UiFreshness from '../../../app/components/ui/Freshness.vue'
import { stubServerClock } from '../../helpers/server-clock'

const COST_CENTRE = 'APAC · CTO'
const CHARGEABLE = '5.12'
const PROVIDER_REPORTED = '1449.70'

const DAY = 14
const DAYS_IN_MONTH = 31

const runRate = (mtd: string, daysElapsed = DAY) => ({
  projected_month_end_usd: ((Number(mtd) / daysElapsed) * DAYS_IN_MONTH).toFixed(2),
  days_elapsed: daysElapsed,
  days_in_month: DAYS_IN_MONTH,
  method: 'linear-mtd',
  is_projection: true,
})

const bucket = (
  code: string,
  name: string,
  cost: string,
  allocation: string,
  extra: Record<string, unknown> = {},
) => ({
  project_code: code,
  display_name: name,
  cost_usd: cost,
  tokens: 1_000_000,
  allocation_total_usd: allocation,
  is_active_now: false,
  source: 'assigned',
  ended: false,
  tools: [],
  ...extra,
})

const BUCKETS = [
  bucket('apac-internal-projects', 'APAC Internal Projects', '362.03', '1000.00'),
  bucket('tokenscope-public', 'TokenScope Support', '358.46', '1000.00', { is_active_now: true }),
  bucket('tuckwell-support', 'Foundation Scholarship Portal', '101.71', '500.00'),
  bucket('apac-q2-presales', 'APAC Q2 Solutions Presales', '0.00', '500.00'),
]

const disclosure = {
  attributed_usage_usd: '967.15',
  provider_reported_usd: PROVIDER_REPORTED,
  chargeable_usd: CHARGEABLE,
  declared_personal: [
    {
      tool: 'claude-code',
      label: 'Claude Code',
      subscription_type: 'Claude Max 20',
      monthly_cost_usd: '200.00',
      declared_at: '2026-07-30T09:00:00.000Z',
      usage_mtd_usd: '953.60',
    },
  ],
  declared_personal_usage_usd: '953.60',
  tool_gaps: [],
  cost_centre: COST_CENTRE,
  billing_states: [
    {
      tool: 'claude-code',
      label: 'Claude Code',
      state: 'declared-personal',
      usd: '953.60',
      subscription_type: 'Claude Max 20',
    },
    { tool: 'copilot-cli', label: 'Copilot', state: 'exempt', usd: '8.43', subscription_type: null },
    {
      tool: 'claude-ai',
      label: 'Claude Chat',
      state: 'charged',
      usd: CHARGEABLE,
      subscription_type: null,
    },
  ],
}

type Deep = Record<string, unknown>

const baseFixture = () => ({
  month_to_date: '2026-07',
  total_cost_usd: '822.20',
  total_tokens: 564_240_000,
  total_allocation_usd: '3000.00',
  base_allowance_usd: '100.00',
  total_quota_usd: '3100.00',
  buckets: BUCKETS.map((b) => ({ ...b })),
  unallocated: {
    total_cost_usd: '144.95',
    total_tokens: 100,
    tagged_cost_usd: '106.88',
    untagged_cost_usd: '38.07',
    needs_tagging_count: 2,
    needs_tagging_sessions: 2,
    needs_tagging_days: 0,
    dismissed_cost_usd: '0.00',
    dismissed_count: 0,
    untaggable_cost_usd: '0.00',
    untaggable_count: 0,
    soft_cap_usd: '100.00',
    over_soft_cap: true,
  },
  tagged_spend: [],
  surfaces: [],
  freshness_minutes_ago: 1,
  note: '',
  headline: {
    lane: 'usage',
    month: '2026-07',
    mtd_usd: '822.20',
    run_rate: runRate('822.20'),
    quota: {
      total_usd: '3100.00',
      base_allowance_usd: '100.00',
      allocation_usd: '3000.00',
      projection: { state: 'not-at-this-pace' },
    },
  },
  disclosure: structuredClone(disclosure),
  has_ever_emitted: true,
})

const passThrough = (tag: string) => ({
  template: `<div data-stub="${tag}"><slot /><slot name="actions" /></div>`,
})

const STUBS: Record<string, unknown> = {
  UiPageHead: { props: ['title'], template: '<h1>{{ title }}</h1>' },
  UiCard: passThrough('card'),
  UiEyebrow: passThrough('eyebrow'),
  UiBadge: { props: ['kind'], template: '<span :data-kind="kind"><slot /></span>' },
  UiButton: passThrough('button'),
  UiFetchErrorBanner: true,
  UiFreshness,
  UiPbar: { props: { pct: null, guide: Boolean }, template: '<div data-testid="pbar" :data-pct="pct" :data-guide="String(!!guide)" />' },
  NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
  Icon: true,
  HomeTagSavedNote: true,
  SessionDetailDrawer: true,
  ActivityDetailDrawer: true,
  ProviderDayDetailDrawer: true,
  ConnectClientDialog: true,
  RecentSpend: true,
  RecapCard: { template: '<div data-testid="recap-card-stub" />' },
  RecapLine: { emits: ['expand'], template: '<button data-testid="recap-line-stub" @click="$emit(`expand`)" />' },
  AllowanceAsk: { props: ['ask', 'atLeast'], template: '<div data-testid="ask-stub" :data-at-least="String(!!atLeast)">{{ ask.steps.join(",") }}</div>' },
  MeLensDisclosure: LensDisclosure,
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

async function mountPage(patch: (f: Deep) => void = () => {}, reads: Record<string, unknown> = {}, lazy: Record<string, Lazy> = {}, hash = '') {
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
  vi.stubGlobal('useFetch', (url: string, opts?: { query?: unknown; default?: () => unknown }) => {
    const isHome = url === '/api/v1/me/home'
    if (isHome) sentQuery = opts?.query
    return {
      data: isHome ? ref(fixture) : isRef(reads[url]) ? reads[url] : ref(url in reads ? reads[url] : (opts?.default?.() ?? {})),
      refresh: vi.fn(),
      pending: ref(false),
      status: ref('success'),
      error: ref(null),
    }
  })
  const Parent = defineComponent({
    components: { HomePage },
    template: '<Suspense><HomePage /></Suspense>',
  })
  const w = mount(Parent, { global: { stubs: STUBS, mocks: FORMAT_MOCKS } })
  await flushPromises()
  return Object.assign(w, { navigate })
}

const headline = (w: Awaited<ReturnType<typeof mountPage>>) => w.get('[data-testid="hero-line"]').text().replace(/\s+/g, ' ')

afterEach(() => vi.unstubAllGlobals())

describe('Home: the one sentence', () => {
  it('says the month and the total, projects plus what is on none', async () => {
    const f = baseFixture()
    expect(Number(f.total_cost_usd) + Number(f.unallocated.total_cost_usd)).toBeCloseTo(967.15, 2)
    const w = await mountPage()
    expect(headline(w)).toContain("You've used $967.15 so far in July.")
    const scalars = w.findAll('[data-mtd-scalar]')
    expect(scalars).toHaveLength(1)
    expect(scalars[0]!.attributes('data-mtd-scalar')).toBe('usage')
    expect(sentQuery).toBeUndefined()
  })

  it('never says "Nothing needs you" while the server has not answered the allowance question', async () => {
    const w = await mountPage()
    expect(w.text()).not.toContain('Nothing needs you')
    expect(w.find('[data-testid="ask-stub"]').exists()).toBe(false)
  })

  it('asks for the stopped tools and the inbox again too when the person comes back to the tab', async () => {
    await mountPage()
    await onVisible()
    expect(refreshed).toEqual(expect.arrayContaining(['/api/v1/me/instances', '/api/v1/me/inbox?ack_state=unread&limit=1']))
  })

  const notAsked = (f: Deep) => {
    f.allowance_ask = { asked: false, allowance_usd: '100.00', open_usd: '0.00', steps: [] }
    f.coverage = { applicable: false, denominator: null, connected: 0, nonConnected: 0, stale: false }
  }

  const overQuiet = (f: Deep) => {
    notAsked(f)
    f.allowance_ask = { asked: false, allowance_usd: '100.00', open_usd: '144.95', steps: [] }
  }

  it('says over the allowance with nothing to do as a quiet line, and then not "Nothing needs you"', async () => {
    const w = await mountPage(overQuiet)
    const line = w.get('[data-testid="over-allowance-quiet"]')
    expect(line.text()).toBe("Over the allowance. There's nothing you need to do.")
    expect(line.find('a, button').exists()).toBe(false)
    expect(line.classes().join(' ')).not.toContain('rag')
    expect(w.get('[data-testid="hero-unallocated-state"]').text()).toBe('allowance $100.00')
    expect(w.text()).not.toContain('Nothing needs you')
    expect(w.find('[data-testid="ask-stub"]').exists()).toBe(false)
  })

  it('still counts what else is waiting beside that line', async () => {
    const w = await mountPage(overQuiet, {}, { '/api/v1/me/inbox?ack_state=unread&limit=1': { data: { items: [], total: 1 } } })
    expect(headline(w)).toContain('One thing needs you.')
    expect(w.find('[data-testid="over-allowance-quiet"]').exists()).toBe(true)
  })

  it('says it once every source has answered and none has anything', async () => {
    expect(headline(await mountPage(notAsked))).toContain('Nothing needs you.')
  })

  it.each([
    ['the inbox', { '/api/v1/me/inbox?ack_state=unread&limit=1': { status: 'pending' as const } }],
    ['the tools', { '/api/v1/me/instances': { status: 'error' as const } }],
  ])('leaves it out while %s have not answered', async (_n, lazy) => {
    expect((await mountPage(notAsked, {}, lazy)).text()).not.toContain('Nothing needs you')
  })

  it('never says it while usage is arriving late', async () => {
    const w = await mountPage((f) => {
      notAsked(f)
      f.attribution_stall = { since: '2026-12-15', sessions: 1 }
    })
    expect(w.text()).not.toContain('Nothing needs you')
    expect(headline(w)).toContain('at least $967.15')
    expect(w.find('[data-testid="incomplete-note"]').exists()).toBe(false)
  })

  it('a check for late usage that failed is not a check that found none: "at least", never "Nothing needs you"', async () => {
    const w = await mountPage((f) => {
      notAsked(f)
      f.attribution_stall = { readFailed: true }
    })
    expect(headline(w)).toContain('at least $967.15')
    expect(w.text()).not.toContain('Nothing needs you')
  })

  it('has one page heading, the statement under it, and says what needs you in a region that was already there', async () => {
    const w = await mountPage(notAsked, {}, { '/api/v1/me/instances': { status: 'pending' } })
    expect(w.findAll('h1').map((h) => h.text())).toEqual(['Hello Priya.'])
    expect(w.get('[data-testid="hero-summary"] h2').text()).toContain("You've used")
    const waiting = w.get('[data-testid="needs-you"]')
    expect(waiting.attributes('role')).toBe('status')
    expect(waiting.text()).toBe('')
    const settled = await mountPage(notAsked)
    expect(settled.get('[data-testid="needs-you"]').text()).toBe('Nothing needs you.')
    expect(settled.get('[data-testid="hero-summary"] h2').text()).not.toContain('Nothing needs you')
  })

  it('states only the amount when the allowance answer could not be read, however far over it looks', async () => {
    const w = await mountPage((f) => {
      notAsked(f)
      f.allowance_ask = null
      ;(f.unallocated as Deep).total_cost_usd = '900.00'
    })
    const text = w.get('[data-testid="hero-summary"]').text()
    expect(w.get('[data-testid="not-on-a-project"]').text()).toContain('$900.00')
    expect(text).not.toMatch(/over the allowance|over your|nothing you need|nothing needs/i)
    expect(w.find('[data-testid="allowance-bar"]').exists()).toBe(false)
    expect(w.find('[data-testid="ask-stub"]').exists()).toBe(false)
  })

  it('takes the answer from the server alone: not over by its word, whatever the amounts beside it say', async () => {
    const w = await mountPage((f) => {
      notAsked(f)
      ;(f.unallocated as Deep).total_cost_usd = '900.00'
      ;(f.unallocated as Deep).over_soft_cap = true
    })
    expect(w.find('[data-testid="over-allowance-quiet"]').exists()).toBe(false)
    expect(headline(w)).toContain('Nothing needs you.')
    expect(w.get('[data-testid="allowance-bar"]').attributes('data-guide')).toBe('true')
  })

  it.each([
    ['not sent', undefined],
    ['not read', { applicable: false, denominator: null, connected: 0, stale: false, readFailed: true }],
    ['incomplete', { applicable: true, denominator: 2, connected: 1, stale: false }],
    ['unknown', { applicable: true, denominator: null, connected: 1, stale: true }],
  ])('Copilot coverage %s: "at least", the badge and no "Nothing needs you", only for someone with Copilot usage of their own', async (_n, coverage) => {
    const page = (own: boolean) => mountPage((f) => {
      notAsked(f)
      f.coverage = coverage
      f.own_copilot_usage = own
    })
    const theirs = await page(true)
    expect(headline(theirs)).toContain('at least $967.15')
    expect(theirs.text()).not.toContain('Nothing needs you')
    expect(theirs.find('[data-testid="me-copilot-coverage"]').exists()).toBe(true)
    const other = await page(false)
    expect(headline(other)).toContain("You've used $967.15")
    expect(headline(other)).toContain('Nothing needs you.')
    expect(other.find('[data-testid="me-copilot-coverage"]').exists()).toBe(false)
  })

  it('leaves it out when a figure is missing a price, and says "at least" beside it', async () => {
    const w = await mountPage((f) => {
      notAsked(f)
      f.codex = { pricing: 'rate-unavailable' }
    })
    expect(headline(w)).toContain('at least $967.15')
    expect(w.text()).not.toContain('Nothing needs you')
    expect(w.get('[data-testid="incomplete-note"]').text()).toContain('no price yet')
  })

  it('counts a waiting inbox item and a stopped tool, and shows a line for each', async () => {
    const w = await mountPage(notAsked, {}, {
      '/api/v1/me/inbox?ack_state=unread&limit=1': { data: { items: [], total: 1 } },
      '/api/v1/me/instances': {
        data: { instances: [{ instance_id: 'i1', tool: 'claude-code', display_name: 'laptop', last_emission: '2026-11-05T01:00:00Z', revoked: false, state: 'cannot-send' }] },
      },
    })
    expect(headline(w)).toContain('2 things need you.')
    expect(w.get('[data-testid="inbox-waiting"]').text()).toContain('1 thing is waiting')
    expect(w.get('[data-testid="stopped-tool-i1"]').text()).toContain("Claude Code's figures run to 4 Nov. It stopped sending from laptop.")
  })

  const device = (over: Deep = {}) => ({
    instance_id: '77d7c923-0000-4000-8000-000000000001', tool: 'claude-code', display_name: 'laptop',
    last_emission: '2026-07-10T01:00:00Z', revoked: false, state: 'cannot-send', ...over,
  })
  const devices = (...instances: Deep[]) => ({ '/api/v1/me/instances': { data: { instances } } })

  it('with a stopped tool the total is "at least" for the month, and the day is on the tool\'s own line', async () => {
    const w = await mountPage(notAsked, {}, devices(device()))
    expect(headline(w)).toContain("You've used at least $967.15 so far in July.")
    expect(headline(w)).not.toMatch(/\d Jul/)
    expect(w.get('[data-testid^="stopped-tool-"]').text()).toContain("Claude Code's figures run to 9 Jul.")
    expect(w.find('[data-testid="incomplete-note"]').exists()).toBe(false)
  })

  it('with two stopped tools each line gives its own last whole day, across a month too', async () => {
    const second = device({ instance_id: '9a1e0000-0000-4000-8000-000000000002', last_emission: '2026-07-01T01:00:00Z' })
    const w = await mountPage(notAsked, {}, devices(device(), second))
    expect(headline(w)).toContain('at least $967.15 so far in July.')
    expect(w.findAll('[data-testid^="stopped-tool-"]').map((l) => l.text().match(/run to (.+?)\./)![1])).toEqual(['9 Jul', '30 Jun'])
  })

  it('a check of the tools that failed leaves the total "at least" too', async () => {
    expect(headline(await mountPage(notAsked, {}, { '/api/v1/me/instances': { status: 'error' } }))).toContain('at least $967.15')
  })

  it.each([['before this month', '2026-06-20T01:00:00Z'], ['on no known day', null]])('stopped %s: still "at least", with no day claimed', async (_n, last) => {
    expect(headline(await mountPage(notAsked, {}, devices(device({ last_emission: last }))))).toContain('at least $967.15 so far in July.')
  })

  it('names the tool once for a device with no name, and links to the devices', async () => {
    const line = (await mountPage(notAsked, {}, devices(device({ display_name: null })))).get('[data-testid^="stopped-tool-"]')
    expect(line.text()).toContain('Device 77d7c923')
    expect(line.text().match(/Claude Code/g)).toHaveLength(1)
    expect(line.get('a').attributes('href')).toBe('/account#your-devices')
  })

  it.each([
    ['sending', {}],
    ['idle', {}],
    ['idle', { last_emission: null }],
    ['not-in-use', {}],
    ['revoked', { revoked: true }],
    ['cannot-send', { revoked: true }],
  ])('a device that is %s (%j) raises no line and leaves the total firm', async (state, over) => {
    const w = await mountPage(notAsked, {}, devices(device({ state, ...over })))
    expect(w.find('[data-testid^="stopped-tool-"]').exists()).toBe(false)
    expect(headline(w)).toContain("You've used $967.15 so far in July. Nothing needs you.")
  })

  it('says it could not check the tools, announces it, and Try again repeats that read until it answers', async () => {
    const line = '[data-testid="tools-check-failed"]'
    expect((await mountPage(notAsked)).find(line).exists()).toBe(false)
    expect((await mountPage(notAsked, {}, { '/api/v1/me/instances': { status: 'pending' } })).find(line).exists()).toBe(false)
    const read = { status: ref('error'), error: ref<unknown>({ statusCode: 500 }), data: ref<unknown>(null) }
    let settle = () => {}
    const refresh = vi.fn(() => new Promise<void>((done) => (settle = done)))
    const w = await mountPage(notAsked, {}, { '/api/v1/me/instances': { live: { ...read, refresh } } })
    expect(w.get(`${line} [role="alert"]`).text()).toBe("Couldn't check your tools.")
    expect(w.text()).not.toContain('Nothing needs you')
    const again = w.get('[data-testid="tools-check-again"]')
    expect(again.text()).toBe('Try again')
    await again.trigger('click')
    await again.trigger('click')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(w.get(`${line} [role="alert"]`).text()).toBe('Checking your tools…')
    settle()
    await flushPromises()
    expect(w.get(`${line} [role="alert"]`).text()).toBe("Couldn't check your tools.")
    await again.trigger('click')
    Object.assign(read.status, { value: 'success' })
    read.error.value = null
    read.data.value = { instances: [] }
    settle()
    await flushPromises()
    expect(w.find(line).exists()).toBe(false)
    expect(headline(w)).toContain('Nothing needs you.')
  })

  it('names the provider whose figures are late, and then says neither a firm total nor "Nothing needs you"', async () => {
    const w = await mountPage((f) => {
      notAsked(f)
      f.late_feeds = [{ name: 'GitHub Copilot', days: 2 }]
    })
    expect(w.get('[data-testid="late-feeds"]').text()).toBe("GitHub Copilot's figures are 2 days late. There's nothing for you to do.")
    expect(headline(w)).toContain('at least $967.15 so far in July.')
    expect(w.text()).not.toContain('Nothing needs you')
    expect((await mountPage(notAsked)).find('[data-testid="late-feeds"]').exists()).toBe(false)
  })

  const noneYet = (f: Deep) => {
    notAsked(f)
    f.total_cost_usd = '0.00'
    f.buckets = []
    ;(f.unallocated as Deep).total_cost_usd = '0.00'
  }
  it.each([['who has used tools before', true], ['who never has', false]])('figures only late and nothing recorded, for a person %s: says so, then the late line', async (_n, ever) => {
    const w = await mountPage((f) => {
      noneYet(f)
      f.has_ever_emitted = ever
      f.late_feeds = [{ name: 'GitHub Copilot', days: 2 }]
    })
    expect(headline(w)).toBe('No usage recorded yet in July.')
    expect(w.get('[data-testid="late-feeds"]').text()).toContain('2 days late')
    expect(w.text()).not.toContain('at least $0.00')
    expect(w.text()).not.toContain('Nothing needs you')
  })

  it('a tool that stopped with nothing recorded this month never reads "at least $0.00"', async () => {
    const w = await mountPage(noneYet, {}, devices(device()))
    expect(headline(w)).toContain('No usage recorded yet in July.')
    expect(w.text()).not.toContain('at least $0.00')
  })

  it('marks the total and only the project whose usage has no price', async () => {
    const w = await mountPage((f) => {
      notAsked(f)
      const [first, second] = f.buckets as Deep[]
      first!.at_least_usd = '362.02'
      Object.assign(second!, { cost_usd: '0.00', at_least_usd: '0.00' })
    })
    expect(headline(w)).toContain('at least $')
    expect(w.get('[data-testid="incomplete-note"]').text()).toContain('no price yet')
    const priced = w.get('[data-testid="usage-bucket-apac-internal-projects"]')
    expect(priced.text()).toContain('at least $362.02')
    expect(priced.find('[data-testid="pbar"]').exists()).toBe(false)
    const none = w.get('[data-testid="usage-bucket-tokenscope-public"]').text()
    expect(none).toContain('Unknown')
    expect(none).not.toContain('$0.00')
    const other = w.get('[data-testid="usage-bucket-tuckwell-support"]')
    expect(other.text()).toContain('$101.71')
    expect(other.text()).not.toContain('at least')
    expect(other.find('[data-testid="pbar"]').exists()).toBe(true)
    expect(w.get('[data-testid="not-on-a-project"]').text()).not.toContain('at least')
  })

  it('usage on no project, some of it with no price: a floor, no bar, and no word on being within the allowance', async () => {
    const w = await mountPage((f) => {
      notAsked(f)
      Object.assign(f.unallocated as Deep, { total_cost_usd: '40.01', at_least_usd: '40.00' })
    })
    expect(w.get('[data-testid="not-on-a-project"]').text()).toContain('at least $40.00')
    expect(w.find('[data-testid="allowance-bar"]').exists()).toBe(false)
    expect(headline(w)).toContain('at least $862.21')
    const text = w.get('[data-testid="hero-summary"]').text()
    expect(text).not.toMatch(/within|under your|left of|over the allowance|nothing needs you|nothing you need/i)
  })

  it('a total that is a floor is the one rounded down, so it is never above the rows under it', async () => {
    const w = await mountPage((f) => {
      f.total_floor_usd = '862.20'
      Object.assign(f.unallocated as Deep, { total_cost_usd: '40.01', at_least_usd: '40.00' })
    })
    expect(headline(w)).toContain('at least $862.20')
  })

  it('usage on no project, none of it with a price: Unknown, never $0.00', async () => {
    const w = await mountPage((f) => {
      notAsked(f)
      Object.assign(f.unallocated as Deep, { total_cost_usd: '0.00', at_least_usd: '0.00' })
    })
    const row = w.get('[data-testid="not-on-a-project"]').text()
    expect(row).toContain('Unknown')
    expect(row).not.toContain('$0.00')
    expect(w.find('[data-testid="allowance-bar"]').exists()).toBe(false)
    expect(headline(w)).toContain('at least $822.20')
    expect(w.text()).not.toContain('Nothing needs you')
  })

  it('a first month with only unpriced usage is not "No usage yet"', async () => {
    const w = await mountPage((f) => {
      notAsked(f)
      f.has_ever_emitted = false
      f.total_cost_usd = '0.00'
      f.buckets = []
      Object.assign(f.unallocated as Deep, { total_cost_usd: '0.00', at_least_usd: '0.00' })
    })
    expect(headline(w)).toBe('Your usage in July has no price yet.')
    expect(w.get('[data-testid="hero-summary"]').text()).not.toContain('at least $0.00')
    expect(w.find('[data-testid="incomplete-note"]').exists()).toBe(false)
    expect(w.get('[data-testid="not-on-a-project"]').text()).toContain('Unknown')
  })

  it('unpriced usage with the priced part alone over the allowance: over, and asked only when the server asks', async () => {
    const floor = (f: Deep) => Object.assign(f.unallocated as Deep, { at_least_usd: '144.95' })
    const quiet = await mountPage((f) => {
      overQuiet(f)
      floor(f)
    })
    expect(quiet.get('[data-testid="over-allowance-quiet"]').text()).toBe("Over the allowance. There's nothing you need to do.")
    expect(quiet.get('[data-testid="not-on-a-project"]').text()).toContain('at least $144.95')
    expect(quiet.find('[data-testid="allowance-bar"]').exists()).toBe(false)
    expect(quiet.find('[data-testid="ask-stub"]').exists()).toBe(false)
    const asked = await mountPage((f) => {
      floor(f)
      f.allowance_ask = { asked: true, allowance_usd: '100.00', open_usd: '144.95', steps: ['tag-items'] }
    })
    expect(asked.get('[data-testid="ask-stub"]').attributes('data-at-least')).toBe('true')
    expect(asked.find('[data-testid="over-allowance-quiet"]').exists()).toBe(false)
  })

  it('explains the allowance once: the ask says it, so the statement does not', async () => {
    const w = await mountPage((f) => {
      f.allowance_ask = { asked: true, steps: ['tag-items'] }
    })
    expect(w.find('[data-testid="ask-stub"]').exists()).toBe(true)
    expect(w.find('[data-testid="allowance-meaning"]').exists()).toBe(false)
  })

  it('shows the ask, and counts it, only when the server asks', async () => {
    const w = await mountPage((f) => {
      f.allowance_ask = { asked: true, steps: ['default-project', 'tag-items'] }
    })
    expect(w.get('[data-testid="ask-stub"]').text()).toBe('default-project,tag-items')
    expect(headline(w)).toContain('One thing needs you.')
  })
})

describe('Home: one list, projects then what is on none', () => {
  it('lists projects with the fullest first, then Not on a project against the allowance', async () => {
    const w = await mountPage()
    const list = w.get('[data-testid="project-bucket-list"]')
    expect(list.findAll('li')).toHaveLength(4)
    expect(list.findAll('li')[0]!.text()).toContain('APAC Internal Projects')
    const rest = w.get('[data-testid="not-on-a-project"]')
    expect(rest.text()).toContain('$144.95')
    expect(w.get('[data-testid="hero-unallocated-state"]').text()).toBe('allowance $100.00')
    expect(w.get('[data-testid="allowance-meaning"]').text()).toContain('Going over blocks nothing')
    expect(w.find('[data-testid="even-share-meaning"]').exists()).toBe(false)
  })

  it('the total moves with what is on no project', async () => {
    const w = await mountPage((f) => {
      ;(f.unallocated as Deep).total_cost_usd = '244.95'
    })
    expect(headline(w)).toContain('$1,067.15')
  })

  it('a share set to $0 is still a share; no share set and no budget say so', async () => {
    const w = await mountPage((f) => {
      f.buckets = [
        bucket('zero', 'Set to nothing', '5.00', '0.00', { budget_share: 'set' }),
        bucket('unset', 'Left out', '5.00', '0.00', { budget_share: 'unset' }),
        bucket('none', 'No budget', '5.00', '0.00'),
      ] as unknown as typeof f.buckets
    })
    expect(w.get('[data-testid="usage-bucket-zero"]').text()).toContain('your part $0.00')
    expect(w.get('[data-testid="usage-bucket-unset"]').text()).toContain('no share set for you')
    expect(w.get('[data-testid="usage-bucket-none"]').text()).toContain('no budget set')
    expect(w.find('[data-testid="pace-none"]').exists()).toBe(false)
  })

  it('gives no pace verdict on day 1, and "On pace to exceed" once there are days behind it', async () => {
    const at = (day: number) =>
      mountPage((f) => {
        f.buckets = [bucket('p', 'P', '379.83', '1000.00')]
        ;(f.headline as Deep).run_rate = runRate('379.83', day)
      })
    expect((await at(1)).find('[data-testid="pace-p"]').exists()).toBe(false)
    expect((await at(3)).get('[data-testid="pace-p"]').text()).toBe('On pace to exceed')
  })

  it('with some usage unpriced it projects no pace, and says "Over" only once the priced part is over', async () => {
    const at = (cost: string, floor: string) =>
      mountPage((f) => {
        f.buckets = [bucket('p', 'P', cost, '1000.00', { at_least_usd: floor })]
        ;(f.headline as Deep).run_rate = runRate(cost, 3)
      })
    expect((await at('379.83', '379.82')).find('[data-testid="pace-p"]').exists()).toBe(false)
    expect((await at('1200.01', '1200.00')).get('[data-testid="pace-p"]').text()).toBe('Over')
  })

  it('shows the allowance beside the amount while there is one', async () => {
    const w = await mountPage((f) => {
      ;(f.unallocated as Deep).total_cost_usd = '40.00'
    })
    expect(w.get('[data-testid="hero-unallocated-state"]').text()).toBe('allowance $100.00')
  })

  it.each([['0', 0], ['"0.00"', '0.00'], ['missing', undefined]])('with an allowance of %s, shows the name and the amount alone', async (_n, cap) => {
    const w = await mountPage((f) => {
      ;(f.unallocated as Deep).soft_cap_usd = cap
      f.allowance_ask = { asked: false, allowance_usd: cap, open_usd: '144.95', steps: [] }
    })
    expect(w.get('[data-testid="not-on-a-project"]').text().replace(/\s+/g, ' ')).toBe('Not on a project$144.95')
    expect(w.get('[data-testid="not-on-a-project"]').find('[role="progressbar"], .rounded').exists()).toBe(false)
    expect(w.find('[data-testid="allowance-bar"]').exists()).toBe(false)
    expect(w.get('[data-testid="hero-summary"]').text().toLowerCase()).not.toContain('allowance')
  })

  it('an even share is named as one, with no verdict; an amount a manager set keeps "Over"', async () => {
    const w = await mountPage((f) => {
      f.buckets = [
        bucket('even', 'Shared one', '900.00', '300.00', { budget_share: 'even' }),
        bucket('set', 'Split one', '900.00', '300.00', { budget_share: 'set' }),
        bucket('left-out', 'Left out', '5.00', '0.00', { budget_share: 'unset' }),
      ] as unknown as typeof f.buckets
    })
    const list = w.get('[data-testid="project-bucket-list"]').text()
    expect(list).toContain('even share $300.00')
    expect(list).toContain('your part $300.00')
    expect(list).toContain('no share set for you')
    expect(w.find('[data-testid="pace-even"]').exists()).toBe(false)
    expect(w.get('[data-testid="pace-set"]').text()).toBe('Over')
    expect(w.findAll('[data-testid="pbar"]').map((b) => b.attributes('data-guide'))).toEqual(['true', 'false'])
    expect(w.get('[data-testid="even-share-meaning"]').text()).toContain("It's a guide, not a limit.")
  })

  it("a project's only member sees its budget and is warned as they pass it, never an even share", async () => {
    const w = await mountPage((f) => {
      f.buckets = [bucket('solo', 'Only me', '2100.00', '1000.00', { budget_share: 'sole' })] as unknown as typeof f.buckets
    })
    const row = w.get('[data-testid="usage-bucket-solo"]')
    expect(row.text()).toContain('budget $1,000.00')
    expect(row.text()).not.toContain('even share')
    expect(w.get('[data-testid="pace-solo"]').text()).toBe('Over')
    expect(w.findAll('[data-testid="pbar"]').map((b) => b.attributes('data-guide'))).toEqual(['false'])
    expect(w.find('[data-testid="even-share-meaning"]').exists()).toBe(false)
  })

  it('says "assigned" where the budget would be for a project the reader is only assigned to', async () => {
    const w = await mountPage((f) => {
      ;(f.buckets as unknown[]).push(bucket('q3', 'Q3 Results', '300.00', '0.00', { source: 'contributed', assigned_only: true }))
    })
    expect(w.get('[data-testid="bucket-assigned-q3"]').text()).toBe('assigned')
    expect(w.get('[data-testid="usage-bucket-q3"]').find('[data-testid="contributed-badge"]').exists()).toBe(false)
  })

  it('has no tagged card, no Activity table and no Still undecided list', async () => {
    const w = await mountPage()
    for (const gone of ['spill-card', 'activity-card', 'untagged-card']) {
      expect(w.find(`[data-testid="${gone}"]`).exists(), gone).toBe(false)
    }
    expect(w.get('[data-testid="connect-another"]').attributes('href')).toBe('/account#connect-a-tool')
    expect(w.find('[data-testid="my-team-line"]').exists()).toBe(false)
  })

  it('offers the team line only to a person who has a team', async () => {
    const w = await mountPage(() => {}, {}, { '/api/v1/me/reporting-lines': { data: { hasReports: true } } })
    expect(w.get('[data-testid="my-team-line"]').attributes('href')).toBe('/usage#my-team')
  })

  it('sends an old /#worklist link to the list on My usage', async () => {
    expect((await mountPage(() => {}, {}, {}, '#worklist')).navigate).toHaveBeenCalledWith('/usage#worklist', { replace: true })
    expect((await mountPage()).navigate).not.toHaveBeenCalled()
  })

  it('says which day a default project counts from, in the month it was set, and who assigned the reader', async () => {
    const shares = [{ projectId: 'p', projectName: 'Harbour', pct: 100, projectEnded: false }]
    const w = await mountPage(() => {}, {}, {
      '/api/v1/me/default-project': { data: { defaults: [{ tool: '*', fromDay: '2026-11-09', shares }], choices: [] } },
      '/api/v1/me/assignments': { data: { assignments: [{ id: 'a1', shares, by: 'Noah', fromDay: '2026-11-01', toDay: null, viaUnit: null, tools: null }], earliestDay: '2026-09-01' } },
    })
    expect(w.get('[data-testid="default-set-line"]').text()).toContain('From 9 Nov, new usage you do not tag goes to Harbour.')
    expect(w.get('[data-testid="assignment-line"]').text()).toContain('Noah put your AI usage on Harbour')
  })

  it('names the tool a default is for, so two defaults never claim the same usage', async () => {
    const shares = (projectName: string) => [{ projectId: projectName, projectName, pct: 100, projectEnded: false }]
    const w = await mountPage(() => {}, {}, {
      '/api/v1/me/default-project': {
        data: { defaults: [{ tool: '*', fromDay: '2026-11-09', shares: shares('Harbour') }, { tool: 'codex', fromDay: '2026-11-10', shares: shares('Atlas') }], choices: [] },
      },
    })
    expect(w.findAll('[data-testid="default-set-line"]').map((l) => l.text())).toEqual([
      'From 9 Nov, new usage you do not tag in your other tools goes to Harbour. Earlier days do not move.',
      'From 10 Nov, new OpenAI Codex usage you do not tag goes to Atlas. Earlier days do not move.',
    ])
  })
})

describe('dashboard — RENDERING what reaches the cost centre (given states)', () => {
  it('names the amount and the COST CENTRE, human and region-qualified', async () => {
    const w = await mountPage()
    expect(w.find('[data-testid="chargeable-line"]').text()).toBe(
      '$5.12 of this month reaches APAC · CTO',
    )
    expect(w.find('[data-testid="lens-disclosure-line"]').text()).not.toContain('apac-cto')
  })

  it('says "None of this month" rather than a bare zero when nothing is charged', async () => {
    const w = await mountPage((f) => {
      const d = f.disclosure as Deep
      d.chargeable_usd = '0.00'
      d.billing_states = (d.billing_states as { state: string }[]).filter(
        (b) => b.state !== 'charged',
      )
    })
    expect(w.find('[data-testid="chargeable-line"]').text()).toBe(
      'None of this month reaches APAC · CTO',
    )
  })

  it('falls back to the unqualified subject when no cost centre resolves', async () => {
    const w = await mountPage((f) => {
      ;(f.disclosure as Deep).cost_centre = null
    })
    expect(w.find('[data-testid="chargeable-line"]').text()).toBe(
      '$5.12 of this month is chargeable, but your placement resolves to no Business Unit',
    )
  })

  it('says nothing false when there is NO cost centre AND nothing chargeable', async () => {
    const w = await mountPage((f) => {
      const d = f.disclosure as Deep
      d.cost_centre = null
      d.chargeable_usd = '0.00'
      d.billing_states = []
    })
    const line = w.find('[data-testid="chargeable-line"]').text()
    expect(line).toBe('Nothing this month is chargeable to a Business Unit')
    expect(line).not.toContain('reaches ')
  })

  it('keeps the itemisation behind the (i) rather than on the fold', async () => {
    const w = await mountPage()
    expect(w.find('[data-testid="chargeable-breakdown"]').exists()).toBe(false)
    await w.find('[data-testid="chargeable-info-toggle"]').trigger('click')
    expect(w.find('[data-testid="chargeable-breakdown"]').exists()).toBe(true)
  })

  it('gives THREE genuinely different reasons, not one collapsed "nothing"', async () => {
    const w = await mountPage()
    await w.find('[data-testid="chargeable-info-toggle"]').trigger('click')
    const pop = w.find('[data-testid="chargeable-breakdown"]').text()

    expect(pop).toContain('$953.60')
    expect(pop).toContain('usage recorded while your declared Claude Max 20 was active')
    expect(pop).not.toContain('no Insight invoice exists')
    expect(pop).not.toContain('what you pay for yourself')

    expect(pop).toContain('$8.43')
    expect(pop).toContain('not charged on')
    expect(pop).not.toContain('NFR agreement')
    expect(pop).toContain('real usage, no money')
    expect(pop).toContain('a property of the agreement, not of Copilot')

    expect(pop).toContain('$5.12')
    expect(pop).toContain('invoiced by Anthropic and charged to APAC · CTO')
  })

  it('never shortens the payer into a person', async () => {
    const w = await mountPage()
    await w.find('[data-testid="chargeable-info-toggle"]').trigger('click')
    const text = w.find('[data-testid="lens-disclosure-line"]').text().toLowerCase()
    expect(text).not.toContain('chargeable to you')
    expect(text).not.toContain('nothing chargeable')
  })

  it('offers the chargeback lane where it still reads — the usage-detail page', async () => {
    const w = await mountPage()
    await w.find('[data-testid="chargeable-info-toggle"]').trigger('click')
    expect(w.find('[data-testid="chargeback-view-link"]').exists()).toBe(true)
  })

  it('renders the sentence with no (i) when there is nothing to itemise', async () => {
    const w = await mountPage((f) => {
      ;(f.disclosure as Deep).billing_states = []
    })
    expect(w.find('[data-testid="chargeable-line"]').exists()).toBe(true)
    expect(w.find('[data-testid="chargeable-info-toggle"]').exists()).toBe(false)
  })
})

describe('dashboard — the onboarding CTA is an OTel-emission question', () => {
  it('an established emitter never sees it', async () => {
    const w = await mountPage()
    expect(w.find('[data-testid="onboarding-cta"]').exists()).toBe(false)
  })

  it('a teammate with nothing on record at all sees it', async () => {
    const w = await mountPage((f) => {
      f.has_ever_emitted = false
      f.total_cost_usd = '0.00'
      f.buckets = []
      f.surfaces = []
    })
    expect(w.find('[data-testid="onboarding-cta"]').exists()).toBe(true)
  })

  it('SPEND ON RECORD IS NOT EMISSION: a Copilot-only teammate still sees it', async () => {
    const w = await mountPage((f) => {
      f.has_ever_emitted = false
    })
    expect(Number((baseFixture() as Deep).total_cost_usd)).toBeGreaterThan(0)
    expect(w.find('[data-testid="onboarding-cta"]').exists()).toBe(true)
  })

  it('a Copilot-only teammate is told what we CAN see, not that there is nothing', async () => {
    const w = await mountPage((f) => {
      f.has_ever_emitted = false
    })
    expect(w.find('[data-testid="onboarding-headline-provider-only"]').exists()).toBe(true)
    expect(w.find('[data-testid="onboarding-headline-new"]').exists()).toBe(false)
    expect(w.find('[data-testid="onboarding-cta"]').text()).not.toContain('No usage yet')
  })

  it.each([
    ['only on no project', () => {}, 'Your provider reports $144.95 this month'],
    ['partly unpriced', (f: Deep) => { (f.unallocated as Deep).at_least_usd = '144.95' }, 'Your provider reports at least $144.95 this month'],
    ['all unpriced', (f: Deep) => { Object.assign(f.unallocated as Deep, { total_cost_usd: '0.00', at_least_usd: '0.00' }) }, 'Your provider reports usage this month that has no price yet.'],
    ['only late', (f: Deep) => { (f.unallocated as Deep).total_cost_usd = '0.00'; f.late_feeds = [{ name: 'GitHub Copilot', days: 2 }] }, 'What is missing is the'],
  ])('someone whose provider usage is %s is never told there is none to see', async (_n, patch, words) => {
    const w = await mountPage((f) => {
      f.has_ever_emitted = false
      f.total_cost_usd = '0.00'
      f.buckets = []
      patch(f)
    })
    expect(w.find('[data-testid="onboarding-headline-new"]').exists()).toBe(false)
    const text = w.get('[data-testid="onboarding-cta"]').text().replace(/\s+/g, ' ')
    expect(text).toContain(words)
    expect(text).not.toContain('$0.00')
  })

  it('a genuinely new teammate still gets the plain invitation', async () => {
    const w = await mountPage((f) => {
      f.has_ever_emitted = false
      f.total_cost_usd = '0.00'
      ;(f.unallocated as Deep).total_cost_usd = '0.00'
      f.buckets = []
      f.surfaces = []
    })
    expect(w.find('[data-testid="onboarding-headline-new"]').exists()).toBe(true)
    expect(w.find('[data-testid="onboarding-headline-provider-only"]').exists()).toBe(false)
  })

  it('an UNANSWERED signal is not emptiness — a failed fetch shows no CTA', async () => {
    const w = await mountPage((f) => {
      delete f.has_ever_emitted
      f.total_cost_usd = '0.00'
      f.buckets = []
      f.surfaces = []
    })
    expect(w.find('[data-testid="onboarding-cta"]').exists()).toBe(false)
  })
})

describe('over-emission flags (#617)', () => {
  it('reads the day as "10 Nov" and the sentence without an em dash', async () => {
    const flag = { id: 'f1', day: '2026-11-10', tool: 'claude-code', otel_usd: '12.00', api_usd: '9.00', over_usd: '3.00', sessions: [] }
    const w = await mountPage(() => {}, { '/api/v1/me/over-emission': { flags: [flag] } })
    const text = w.find('[data-testid="over-emission-flag-f1"]').text().replace(/\s+/g, ' ')
    expect(text).toContain('10 Nov: your tools reported $12.00 and the provider bill is $9.00, so $3.00 is uncorroborated.')
    expect(text).not.toContain('2026-11-10')
    expect(text).not.toContain('—')
  })
})

describe('Home: freshness and lens', () => {
  it('keeps the freshness line, and hides it for a person who never sent device usage (issue 892)', async () => {
    const w = await mountPage()
    expect(w.get('[data-testid="freshness"]').text()).toContain('Updated 1 min ago')
    expect(w.find('[data-testid="lane-toggle"]').exists()).toBe(false)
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
    previous_total_usd: null, change_pct: null, thin: true, habits: [], tone: 'first', sentence: 'You spent $10 on AI tools.', experiments: [],
  })
  async function mountWithRecap(recap: Ref<unknown>) {
    const posts: Array<[string, unknown]> = []
    vi.stubGlobal('$fetch', vi.fn(async (url: string, opts?: { body?: unknown }) => { posts.push([url, opts?.body]); return {} }))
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
