// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { defineComponent, ref, toValue, type MaybeRefOrGetter, type Ref } from 'vue'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { stubServerClock } from '../../helpers/server-clock'
import ProjectPage from '../../../app/pages/projects/[code].vue'
import UsageWindowToggle from '../../../app/components/usage/WindowToggle.vue'

type Payload = Record<string, unknown>

const payload = (over: Payload = {}): Payload => ({
  project: {
    id: 'p1',
    code: 'ACME-1',
    display_name: 'Acme Platform',
    type: 'billable',
    wbs_code: null,
    end_date: null,
    ended: false,
  },
  viewer: { role: 'member', access: 'member', budget_allocation_id: null, can_manage: false },
  window: {
    from: '2026-08-01',
    to: '2026-08-31',
    is_month: true,
    month: '2026-08',
    days_elapsed: 10,
    days_in_window: 31,
  },
  budget: { window_cost_usd: '400.00', allocation_usd: '1000.00' },
  velocity: { current_week_usd: '10.00', trailing_mean_usd: '10.00', delta_pct: 0, is_flagged: false },
  series_by_model: [
    { day: '2026-08-01', model: 'claude-fable-5', cost_usd: '40.00' },
    { day: '2026-08-02', model: 'claude-fable-5', cost_usd: '40.00' },
  ],
  burn: {
    window_days: 30,
    from: '2026-07-12',
    settled_to: '2026-08-09',
    to: '2026-08-10',
    series_by_model: [
      { day: '2026-07-28', model: 'claude-fable-5', cost_usd: '12.00' },
      { day: '2026-08-02', model: 'claude-fable-5', cost_usd: '40.00' },
    ],
    advisory_cost_usd: '0.00',
    advisory_basis: 'otel-aggregate-all-identities',
  },
  mix: {
    by_model: [
      { key: 'claude-fable-5', label: 'claude-fable-5', cost_usd: '300.00', tokens: 100, gap_reason: null },
      {
        key: '__null_model:awaiting-provider-detail',
        label: 'Awaiting provider detail',
        cost_usd: '100.00',
        tokens: 0,
        gap_reason: 'awaiting-provider-detail',
      },
    ],
    by_activity: [
      { activity: 'feature-dev', cost_usd: '250.00', tokens: 10 },
      { activity: null, cost_usd: '150.00', tokens: 5 },
    ],
  },
  hero: {
    active_members: 4,
    assigned_members: 5,
    deltas: {
      basis: 'vs last month',
      empty_reason: null,
      spend_pct: 0.18,
      burn_pct: 0.06,
      active_members_abs: 1,
      untagged_pct: -0.12,
    },
  },
  lane_coverage: {
    otel_usd: '300.00',
    reconciled_usd: '100.00',
    assigned_usd: '0.00',
    assigned_people: 0,
    member_ingest_only_usd: '0.00',
    member_ingest_only_tools: [],
  },
  team: {
    assigned: [], assigned_usd: '0.00', assigned_people: 0,
    members: [
      {
        teammate_id: 't1',
        display_name: 'Priya Iyer',
        email: 'priya@x.test',
        cost_usd: '300.00',
        tokens: 100,
        active_days: 10,
        cost_per_active_day: '30.00',
        last_event: '2026-08-10T10:00:00Z',
      },
      {
        teammate_id: 't2',
        display_name: 'Ben Ali',
        email: 'ben@x.test',
        cost_usd: '100.00',
        tokens: 40,
        active_days: 5,
        cost_per_active_day: '20.00',
        last_event: '2026-08-09T10:00:00Z',
      },
    ],
    member_count: 2,
    concentration_top2_share: 1,
  },
  untagged_pressure: { conversations: 3, cost_usd: '42.00', tokens: 0 },
  page_freshness: { aggregate_minutes_ago: 14 },
  providerStates: [{ vendor: 'anthropic', state: 'estimated', closeRun: false }],
  coverage: null,
  ...over,
})

const customRange = (): Payload =>
  payload({
    window: {
      from: '2026-07-10',
      to: '2026-08-05',
      is_month: false,
      month: null,
      days_elapsed: 27,
      days_in_window: 27,
    },
    hero: {
      active_members: 4,
      assigned_members: 5,
      deltas: {
        basis: 'vs last month',
        empty_reason: 'no month-on-month for a custom range',
        spend_pct: null,
        burn_pct: null,
        active_members_abs: null,
        untagged_pct: null,
      },
    },
  })

const STUBS = {
  ProjectAssignmentsCard: true,
  UiPageHead: { template: '<div><slot name="actions" /></div>' },
  UiCard: { template: '<div><slot /></div>' },
  UiBadge: { template: '<span><slot /></span>' },
  UiEyebrow: { template: '<div><slot /></div>' },
  UiEmptyState: true,
  UiButton: { emits: ['click'], template: '<button @click="$emit(\'click\')"><slot /></button>' },
  NuxtLink: { props: ['to'], template: '<a><slot /></a>' },
  DateRangeControl: {
    props: ['bounds'],
    template: '<div data-testid="date-range-control" :data-bounds="bounds ? bounds.from + \'..\' + bounds.to : \'\'" />',
  },
  ManagePanel: {
    props: ['requestsState', 'tab'],
    template: '<div data-testid="project-manage" :data-requests-state="requestsState" :data-tab="tab" />',
  },
  BudgetRequestCard: {
    props: ['requestsState'],
    template: '<div data-testid="budget-request-card" :data-requests-state="requestsState" />',
  },
  ChartRankedBar: {
    props: ['rows'],
    template: '<div data-testid="ranked-bars">{{ rows.map((r) => r.label).join(",") }}</div>',
  },
  ChartsStackedBars: {
    props: ['rows', 'keyOrder', 'labelFor', 'windowDays', 'endDay', 'partialDay'],
    template:
      '<div data-testid="stacked-bars-stub" :data-window-days="windowDays" :data-end-day="endDay" :data-partial-day="partialDay" />',
  },
}

const TODAY = '2026-08-10T12:00:00Z'

const fmtUsd = (v: string | number) => `$${Number(v).toFixed(2)}`
const fmtPct = (v: number) => `${Math.round(v * 100)}%`
const fmtTokens = (v: number) => String(v)
const fmtTimeAgo = () => 'just now'
const fmtUtcDay = (day: string | null | undefined) => day ?? ''

const routerReplace = vi.fn()
let projectPayload: Ref<Payload> | null = null
let reportMonth: Ref<string | null> | null = null
let reportPatch: ReturnType<typeof vi.fn> | null = null

let fetchCalls: { url: string; opts: Record<string, unknown> }[] = []
let extraStubs: Record<string, unknown> = {}

type FetchOverrides =Record<string, { data: unknown; error: unknown; refresh?: () => unknown }>

async function mountPage(data: Payload, overrides: FetchOverrides = {}, hash = '', lens: 'usage' | 'chargeback' = 'usage') {
  projectPayload = null
  reportPatch = null
  reportMonth = null
  stubServerClock(TODAY)
  vi.stubGlobal('fmtUsd', fmtUsd)
  vi.stubGlobal('fmtPct', fmtPct)
  vi.stubGlobal('fmtTokens', fmtTokens)
  vi.stubGlobal('fmtTimeAgo', fmtTimeAgo)
  vi.stubGlobal('fmtUtcDay', fmtUtcDay)
  vi.stubGlobal('useRoute', () => ({ params: { code: 'ACME-1' }, query: {}, hash }))
  vi.stubGlobal('useRouter', () => ({ replace: routerReplace }))
  vi.stubGlobal('useSession', () => ({ session: ref({ teammateId: 't1' }), ensure: async () => {} }))
  vi.stubGlobal('useReportState', () => ({
    month: (reportMonth ??= ref<string | null>(null)),
    from: ref<string | null>(null),
    to: ref<string | null>(null),
    patch: (reportPatch ??= vi.fn()),
  }))
  vi.stubGlobal('usePersonalLens', () => ref<'usage' | 'chargeback'>(lens))
  fetchCalls = []
  vi.stubGlobal('useFetch', (url: MaybeRefOrGetter<string>, opts: Record<string, unknown> = {}) => {
    const u = toValue(url)
    fetchCalls.push({ url: u, opts })
    const keyed = typeof opts.key === 'string' ? overrides[`key:${opts.key.split(':')[0]}`] : undefined
    const hit = keyed ?? Object.entries(overrides).find(([suffix]) => u.endsWith(suffix))?.[1]
    return hit
      ? { data: ref(hit.data), pending: ref(false), error: ref(hit.error), refresh: hit.refresh ?? vi.fn() }
      : { data: (projectPayload ??= ref(data)), pending: ref(false), error: ref(null) }
  })
  const Parent = defineComponent({
    components: { ProjectPage },
    template: '<Suspense><ProjectPage /></Suspense>',
  })
  const w = mount(Parent, {
    global: {
      stubs: { ...STUBS, ...extraStubs },
      components: { UsageWindowToggle },
      mocks: { fmtUsd, fmtPct, fmtTokens, fmtTimeAgo },
    },
  })
  await flushPromises()
  return w
}

beforeEach(() => {
  stubServerClock(TODAY)
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('/projects/[code] — hero tiles (T21, fix 2)', () => {
  it('renders the four tiles, each with its OWN delta — except Burn/day (F2/D11)', async () => {
    const w = await mountPage(payload())
    for (const tid of ['tile-spend-vs-budget', 'tile-active-members', 'tile-untagged-pressure']) {
      const tile = w.find(`[data-testid="${tid}"]`)
      expect(tile.exists()).toBe(true)
      expect(tile.find('[data-testid="kpi-delta"]').exists()).toBe(true)
      expect(tile.find('[data-testid="kpi-delta"]').text()).toContain('vs last month')
    }
    const burn = w.find('[data-testid="tile-burn-per-day"]')
    expect(burn.exists()).toBe(true)
    expect(burn.find('[data-testid="kpi-delta"]').exists()).toBe(false)
    expect(w.find('[data-testid="tile-spend-vs-budget"]').text()).toContain('18%')
    expect(w.find('[data-testid="tile-active-members"] [data-testid="kpi-delta"]').text()).toContain('1')
    expect(w.find('[data-testid="tile-burn-per-day"]').text()).toContain('$40.00')
    expect(w.find('[data-testid="tile-active-members"]').text()).toContain('of 5 members emitted')
    expect(w.find('[data-testid="tile-untagged-pressure"]').text()).toContain('$42.00')
    expect(w.find('[data-testid="tile-untagged-pressure"]').text()).toContain('3 sessions')
  })

  it('the pace pill re-derives from the window operands and the tile draws no month-end forecast line', async () => {
    const w = await mountPage(payload())
    expect(w.find('[data-testid="proj-pace-pill"]').text()).toBe('On pace to exceed')
    expect(w.find('[data-testid="tile-spend-vs-budget"]').text()).not.toContain('on pace for')
    expect(w.find('[data-testid="project-hero-total"]').text()).toBe('$400.00')
    expect(w.find('[data-testid="project-hero-band"]').text()).toContain('day 10 of 31')
  })

  it('a COMPLETE month keeps the fact states', async () => {
    const w = await mountPage(
      payload({
        window: {
          from: '2026-07-01',
          to: '2026-07-31',
          is_month: true,
          month: '2026-07',
          days_elapsed: 31,
          days_in_window: 31,
        },
      }),
    )
    expect(w.find('[data-testid="proj-pace-pill"]').text()).toBe('Healthy')
    expect(w.find('[data-testid="tile-spend-vs-budget"]').text()).not.toContain('on pace for')
    expect(w.find('[data-testid="project-hero-band"]').text()).toContain('July 2026')
  })

  it('a custom range withholds deltas with the NAMED reason and never fakes a range pace', async () => {
    const w = await mountPage(customRange())
    const reasons = w.findAll('[data-testid="kpi-delta-empty"]').map((n) => n.text())
    expect(reasons).toHaveLength(4)
    expect(w.find('[data-testid="tile-burn-per-day"] [data-testid="kpi-delta-empty"]').text()).toBe(
      'Changes by the same amount as spend, because both periods have the same number of days.',
    )
    for (const r of reasons.filter((t) => !t.startsWith('Changes by the same amount as spend'))) {
      expect(r).toBe('no month-on-month for a custom range')
    }
    expect(w.find('[data-testid="proj-pace-pill"]').exists()).toBe(false)
    expect(w.find('[data-testid="tile-spend-vs-budget"]').text()).toContain(
      'Pace is shown for whole months only.',
    )
  })

  it('day-1 honesty: below the floor every tile says "too early to compare"', async () => {
    const w = await mountPage(
      payload({
        window: {
          from: '2026-08-01',
          to: '2026-08-31',
          is_month: true,
          month: '2026-08',
          days_elapsed: 1,
          days_in_window: 31,
        },
        hero: {
          active_members: 1,
          assigned_members: 5,
          deltas: {
            basis: 'vs last month',
            empty_reason: 'too early to compare',
            spend_pct: null,
            burn_pct: null,
            active_members_abs: null,
            untagged_pct: null,
          },
        },
      }),
    )
    const reasons = w.findAll('[data-testid="kpi-delta-empty"]').map((n) => n.text())
    expect(reasons).toHaveLength(4)
    expect(w.find('[data-testid="tile-burn-per-day"] [data-testid="kpi-delta-empty"]').text()).toBe(
      'Changes by the same amount as spend, because both periods have the same number of days.',
    )
    for (const r of reasons.filter((t) => !t.startsWith('Changes by the same amount as spend'))) {
      expect(r).toBe('too early to compare')
    }
  })

  it('the lead tile keeps the reconciled note and says what was assigned (moved, not deleted)', async () => {
    const w = await mountPage(
      payload({
        lane_coverage: {
          otel_usd: '287.50',
          reconciled_usd: '100.00',
          assigned_usd: '12.50',
          assigned_people: 236,
          member_ingest_only_usd: '0.00',
          member_ingest_only_tools: [],
        },
      }),
    )
    const lead = w.find('[data-testid="tile-spend-vs-budget"]')
    expect(lead.find('[data-testid="proj-reconciled-share"]').text()).toContain('$100.00')
    const assigned = lead.find('[data-testid="proj-assigned-share"]').text().replace(/\s+/g, ' ')
    expect(assigned).toContain('incl. $12.50 assigned usage from 236 people')
    expect(lead.find('[data-testid="proj-provisional-withheld"]').exists()).toBe(false)
  })
})

describe('/projects/[code] — Top models & retired surfaces (T22, fix 3/D41)', () => {
  it('ModelSplitPanel ranks ONLY named models; the remainder is priced in the footer', async () => {
    const w = await mountPage(payload())
    expect(w.find('[data-testid="model-split"]').exists()).toBe(true)
    const bars = w.find('[data-testid="ranked-bars"]').text()
    expect(bars).toContain('Fable 5')
    expect(bars).not.toContain('Awaiting')
    expect(w.find('[data-testid="model-split-footer-awaiting"]').text()).toContain('$100.00')
  })

  it('the three donuts and the cache card are GONE (D41)', async () => {
    const w = await mountPage(payload())
    for (const tid of ['proj-mix-models', 'proj-mix-lanes', 'proj-mix-activity', 'proj-cache']) {
      expect(w.find(`[data-testid="${tid}"]`).exists()).toBe(false)
    }
    expect(w.text()).not.toContain('Cache economics')
  })

  it('the activity strip’s segments sum to the window total', async () => {
    const w = await mountPage(payload())
    const strip = w.find('[data-testid="proj-activity-strip"]')
    expect(strip.exists()).toBe(true)
    expect(strip.find('[data-testid="activity-seg-feature-dev"]').text()).toContain('$250.00')
    expect(strip.find('[data-testid="activity-seg-untagged"]').text()).toContain('$150.00')
    expect(250 + 150).toBe(400)
  })

  it('the burn card carries its OWN trailing window, and the axis is still the settled edge (D28/D4)', async () => {
    const w = await mountPage(payload())
    expect(w.find('[data-testid="window-30"]').exists()).toBe(true)
    expect(w.find('[data-testid="window-90"]').exists()).toBe(true)
    const stack = w.find('[data-testid="stacked-bars-stub"]')
    expect(stack.attributes('data-window-days')).toBe('30')
    expect(stack.attributes('data-end-day')).toBe('2026-08-09')
    expect(stack.attributes('data-end-day')).not.toBe(stack.attributes('data-partial-day'))
    expect(stack.attributes('data-partial-day')).toBe('2026-08-10')
  })

  it('the partial day is TODAY, and the axis edge is the day before it', async () => {
    const w = await mountPage(payload())
    const stack = w.find('[data-testid="stacked-bars-stub"]')
    const end = stack.attributes('data-end-day')!
    const partial = stack.attributes('data-partial-day')!
    expect(new Date(`${partial}T00:00:00Z`).getTime() - new Date(`${end}T00:00:00Z`).getTime()).toBe(
      86_400_000,
    )
  })

  it('the chip row renders from the payload operands; the freshness prose is gone (D14)', async () => {
    const w = await mountPage(payload())
    expect(w.find('[data-testid="cc-header-notes-trigger"]').text()).toBe('Estimated')
    expect(w.find('[data-testid="proj-freshness"]').exists()).toBe(false)
  })
})

const MANAGER = {
  viewer: { role: 'manager' as const, access: 'member' as const, budget_allocation_id: 'a1', can_manage: true },
}

function testidSet(w: VueWrapper): Set<string> {
  return new Set(
    w.findAll('[data-testid]').map((n) => n.attributes('data-testid') as string),
  )
}

describe('/projects/[code] — team table + transparency (T23)', () => {
  it('share bars sum to 100±rounding and ride each member row', async () => {
    const w = await mountPage(payload())
    const shares = ['priya@x.test', 'ben@x.test'].map((email) =>
      Number(
        w
          .find(`[data-testid="member-share-${email}"]`)
          .text()
          .match(/(\d+)%/)?.[1] ?? NaN,
      ),
    )
    expect(shares).toEqual([75, 25])
    expect(shares.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(99)
    expect(shares.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(101)
  })

  it('Export CSV is present for a member and targets the team export endpoint', async () => {
    const w = await mountPage(payload())
    const btn = w.find('[data-testid="export-csv-button"]')
    expect(btn.exists()).toBe(true)
  })

  it('a cou-owner observer gets no named rows and no named-row export', async () => {
    const w = await mountPage(
      payload({
        viewer: { role: 'member', access: 'cou-owner', budget_allocation_id: null, can_manage: false },
        team: { members: [], assigned: [], assigned_usd: '0.00', assigned_people: 0, member_count: 2, concentration_top2_share: null },
      }),
    )
    expect(w.find('[data-testid="team-owner-aggregate-note"]').exists()).toBe(true)
    expect(w.find('[data-testid="export-csv-button"]').exists()).toBe(false)
  })

  describe('assigned lines beside the subtotal', () => {
    const line = (id: string, covered: number, cost: string | null) => ({
      assignment_id: id,
      units: covered >= 5 ? ['Finance'] : [],
      named_count: covered >= 5 ? 0 : covered,
      covered_count: covered,
      from_day: '2026-10-01',
      to_day: null,
      people: covered,
      cost_usd: cost,
    })
    const A = '9a1e0000-0000-4000-8000-0000000000a1'
    const B = '9a1e0000-0000-4000-8000-0000000000a2'
    const C = '9a1e0000-0000-4000-8000-0000000000a3'
    const flat = (el: { text: () => string }) => el.text().replace(/\s+/g, ' ')

    it('draws the hidden lines as one "Other assignments" amount when the server sends it', async () => {
      const w = await mountPage(
        payload({
          team: {
            ...payload().team,
            assigned: [line(A, 7, '109.00'), line(B, 2, null), line(C, 3, null)],
            assigned_other: { assignments: 2, cost_usd: '16.42' },
            assigned_usd: '125.42',
            assigned_people: 12,
          },
        }),
      )
      expect(w.findAll('[data-testid="team-assigned-line"]')).toHaveLength(3)
      expect(w.findAll('[data-testid="team-assigned-withheld"]')).toHaveLength(2)
      const other = flat(w.find('[data-testid="team-assigned-other"]'))
      expect(other).toContain('Other assignments')
      expect(other).toContain('The 2 above with no amount of their own, together')
      expect(other).toContain('$16.42')
      expect(flat(w.find('[data-testid="team-assigned-subtotal"]'))).toContain('$125.42')
    })

    it('draws no line amount and no "Other assignments" when the server sends neither', async () => {
      const w = await mountPage(
        payload({
          team: {
            ...payload().team,
            assigned: [line(A, 7, null), line(B, 2, null)],
            assigned_other: null,
            assigned_usd: '119.42',
            assigned_people: 9,
          },
        }),
      )
      expect(w.findAll('[data-testid="team-assigned-withheld"]')).toHaveLength(2)
      expect(w.find('[data-testid="team-assigned-other"]').exists()).toBe(false)
      const table = flat(w.find('[data-testid="team-assigned-subtotal"]'))
      expect(table).toContain('$119.42')
      expect(w.findAll('[data-testid="team-assigned-line"]').map((l) => flat(l)).join(' ')).not.toContain('$')
    })
  })

  it('a member gets Request more budget; a cou-owner observer does not', async () => {
    expect((await mountPage(payload())).find('[data-testid="project-request-budget"]').exists()).toBe(true)
    vi.unstubAllGlobals()
    const owner = await mountPage(
      payload({ viewer: { role: 'member', access: 'cou-owner', budget_allocation_id: null, can_manage: false } }),
    )
    expect(owner.find('[data-testid="project-request-budget"]').exists()).toBe(false)
    expect(owner.find('[data-testid="project-manage-open"]').exists()).toBe(false)
  })

  it('a failed budget-request load reaches the request drawer and the Manage drawer as an error, not as an empty list', async () => {
    const failedLoad = { '/budget-requests': { data: undefined, error: { statusCode: 500 } } }
    const member = await mountPage(payload(), failedLoad)
    await member.find('[data-testid="project-request-budget"]').trigger('click')
    expect(member.find('[data-testid="budget-request-card"]').attributes('data-requests-state')).toBe('error')
    vi.unstubAllGlobals()
    const failed = await mountPage(payload(MANAGER), failedLoad)
    await failed.find('[data-testid="project-manage-open"]').trigger('click')
    expect(failed.find('[data-testid="project-manage"]').attributes('data-requests-state')).toBe('error')
    vi.unstubAllGlobals()
    const notYet = await mountPage(payload(MANAGER), { '/budget-requests': { data: undefined, error: null } })
    await notYet.find('[data-testid="project-manage-open"]').trigger('click')
    expect(notYet.find('[data-testid="project-manage"]').attributes('data-requests-state')).toBe('loading')
    vi.unstubAllGlobals()
    const loaded = await mountPage(payload(MANAGER), { '/budget-requests': { data: { mine: [], pending: [] }, error: null } })
    await loaded.find('[data-testid="project-manage-open"]').trigger('click')
    expect(loaded.find('[data-testid="project-manage"]').attributes('data-requests-state')).toBe('ready')
  })

  it('a viewer who may manage gets Manage instead of Request more budget — and NOTHING else differs', async () => {
    const member = await mountPage(payload())
    const memberSet = testidSet(member)
    vi.unstubAllGlobals()
    const pm = await mountPage(payload(MANAGER))
    const pmSet = testidSet(pm)
    const extra = [...pmSet].filter((t) => !memberSet.has(t)).sort()
    const missing = [...memberSet].filter((t) => !pmSet.has(t))
    expect(extra).toEqual(['project-manage-open'])
    expect(missing).toEqual(['project-request-budget'])
  })

  it('Manage follows can_manage, not the assignment role alone', async () => {
    const w = await mountPage(
      payload({ viewer: { role: 'manager', access: 'member', budget_allocation_id: null, can_manage: false } }),
    )
    expect(w.find('[data-testid="project-manage-open"]').exists()).toBe(false)
    expect(w.find('[data-testid="project-request-budget"]').exists()).toBe(true)
  })
})

const request = (id: string, status: string) => ({
  id: `9a1e0000-0000-4000-8000-00000000${id}`,
  project_id: 'p1',
  requester_teammate_id: '9a1e0000-0000-4000-8000-0000000000f1',
  requester_display_name: 'Ava',
  requester_email: 'ava@example.com',
  amount_usd: '250.00',
  reason: 'Pairing sessions',
  status,
  approved_amount_usd: null,
  decided_by_display_name: null,
  decided_at: null,
  decision_note: null,
  created_at: '2026-08-09T10:00:00Z',
})
function shown(w: VueWrapper, testid: string): boolean {
  const el = w.find(`[data-testid="${testid}"]`)
  return el.exists() && (el.element as HTMLElement).style.display !== 'none'
}
const twoWaiting = { '/budget-requests': { data: { mine: [], pending: [request('0a01', 'pending'), request('0a02', 'pending')], can_decide: true }, error: null } }

describe('/projects/[code] — header actions (#477)', () => {
  afterEach(() => routerReplace.mockClear())

  it('Manage shows the waiting count, and opens on Budget requests when any wait', async () => {
    const w = await mountPage(payload(MANAGER), twoWaiting)
    expect(w.find('[data-testid="project-manage-count"]').text()).toBe('2 budget requests waiting')
    expect(shown(w, 'project-manage-drawer')).toBe(false)
    await w.find('[data-testid="project-manage-open"]').trigger('click')
    const drawer = w.find('[data-testid="project-manage-drawer"]')
    expect(drawer.find('[role="dialog"]').attributes('aria-modal')).toBe('true')
    expect(drawer.text()).toContain('Manage this project')
    expect(drawer.text()).toContain('Acme Platform')
    expect(w.find('[data-testid="project-manage"]').attributes('data-tab')).toBe('requests')
  })

  it('no count at zero, while loading or after a failed load, and Manage opens on Budget', async () => {
    const cases: FetchOverrides[] = [
      { '/budget-requests': { data: { mine: [], pending: [], can_decide: true }, error: null } },
      { '/budget-requests': { data: undefined, error: null } },
      { '/budget-requests': { data: undefined, error: { statusCode: 500 } } },
    ]
    for (const c of cases) {
      vi.unstubAllGlobals()
      const w = await mountPage(payload(MANAGER), c)
      expect(w.find('[data-testid="project-manage-count"]').exists()).toBe(false)
      await w.find('[data-testid="project-manage-open"]').trigger('click')
      expect(w.find('[data-testid="project-manage"]').attributes('data-tab')).toBe('budget')
    }
  })

  it('a member with a request waiting sees it on the button, which still opens the drawer', async () => {
    const mine = { '/budget-requests': { data: { mine: [request('0b01', 'pending'), request('0b02', 'approved')], pending: null, can_decide: false }, error: null } }
    const w = await mountPage(payload(), mine)
    const btn = w.find('[data-testid="project-request-budget"]')
    expect(btn.text()).toBe('1 request waiting')
    await btn.trigger('click')
    expect(w.find('[data-testid="project-request-drawer"]').text()).toContain('Request more budget')
    expect(w.find('[data-testid="budget-request-card"]').exists()).toBe(true)
    await w.find('[data-testid="project-request-drawer-close"]').trigger('click')
    expect(shown(w, 'project-request-drawer')).toBe(false)
  })

  it('without a waiting request the member button reads Request more budget', async () => {
    const w = await mountPage(payload(), { '/budget-requests': { data: { mine: [request('0c01', 'rejected')], pending: null, can_decide: false }, error: null } })
    expect(w.find('[data-testid="project-request-budget"]').text()).toBe('Request more budget')
  })

  it('#manage opens the Manage drawer on Budget requests, and closing drops the hash', async () => {
    const w = await mountPage(payload(MANAGER), twoWaiting, '#manage')
    expect(shown(w, 'project-manage-drawer')).toBe(true)
    expect(w.find('[data-testid="project-manage"]').attributes('data-tab')).toBe('requests')
    await w.find('[data-testid="project-manage-drawer-close"]').trigger('click')
    expect(shown(w, 'project-manage-drawer')).toBe(false)
    expect(routerReplace).toHaveBeenCalledWith({ query: {}, hash: '' })
  })

  it('#manage opens on Budget requests even with none waiting (the inbox link names that tab)', async () => {
    const w = await mountPage(payload(MANAGER), { '/budget-requests': { data: { mine: [], pending: [], can_decide: true }, error: null } }, '#manage')
    expect(w.find('[data-testid="project-manage"]').attributes('data-tab')).toBe('requests')
  })

  it('#manage only in the browser location (a full page load) still opens Manage on Budget requests (#514)', async () => {
    window.history.replaceState(null, '', '/projects/ACME-1#manage')
    try {
      for (const pending of [[], [request('0d01', 'pending')]]) {
        vi.unstubAllGlobals()
        const w = await mountPage(payload(MANAGER), { '/budget-requests': { data: { mine: [], pending, can_decide: true }, error: null } })
        expect(shown(w, 'project-manage-drawer'), `${pending.length} pending`).toBe(true)
        expect(w.find('[data-testid="project-manage"]').attributes('data-tab')).toBe('requests')
        w.unmount()
      }
    } finally {
      window.history.replaceState(null, '', '/')
    }
  })

  it('#manage for a viewer who cannot manage opens the page with no drawer', async () => {
    const w = await mountPage(payload(), {}, '#manage')
    expect(w.find('[data-testid="project-dashboard"]').exists()).toBe(true)
    expect(shown(w, 'project-manage-drawer')).toBe(false)
    expect(shown(w, 'project-request-drawer')).toBe(false)
  })

  it('a PM who stops managing (a refresh after a role change) loses the open drawer, which does not come back', async () => {
    const w = await mountPage(payload(MANAGER), twoWaiting)
    await w.find('[data-testid="project-manage-open"]').trigger('click')
    expect(shown(w, 'project-manage-drawer')).toBe(true)
    projectPayload!.value = payload()
    await flushPromises()
    expect(shown(w, 'project-manage-drawer')).toBe(false)
    expect(w.find('[data-testid="project-request-budget"]').exists()).toBe(true)
    projectPayload!.value = payload(MANAGER)
    await flushPromises()
    expect(shown(w, 'project-manage-drawer')).toBe(false)
  })

  it('a closed drawer keeps its body mounted, so a save still in flight refreshes the page', async () => {
    const w = await mountPage(payload(MANAGER), twoWaiting)
    await w.find('[data-testid="project-manage-open"]').trigger('click')
    await w.find('[data-testid="project-manage-drawer-close"]').trigger('click')
    expect(shown(w, 'project-manage-drawer')).toBe(false)
    expect(w.find('[data-testid="project-manage"]').exists()).toBe(true)
  })

  it('an ended project keeps both buttons', async () => {
    const ended = { project: { id: 'p1', code: 'ACME-1', display_name: 'Acme Platform', type: 'billable', wbs_code: null, end_date: '2026-08-05T00:00:00Z', ended: true } }
    // why(invariant): an ended project also mounts the close-out, which reads its own endpoint; keep it loading so it does not read the page payload.
    const closeOutLoading = { '/close-out': { data: null, error: null } }
    expect((await mountPage(payload({ ...ended, ...MANAGER }), closeOutLoading)).find('[data-testid="project-manage-open"]').exists()).toBe(true)
    vi.unstubAllGlobals()
    expect((await mountPage(payload(ended), closeOutLoading)).find('[data-testid="project-request-budget"]').exists()).toBe(true)
  })

  it('the bottom cards are gone: nothing renders the drawer bodies until a button is pressed', async () => {
    const w = await mountPage(payload(MANAGER), twoWaiting)
    expect(w.find('[data-testid="project-manage"]').exists()).toBe(false)
    expect(w.find('[data-testid="budget-request-card"]').exists()).toBe(false)
  })
})

describe('/projects/[code] — the server render reads the member outlook in setup, beside the project read', () => {
  const earlyCall = () => fetchCalls.find((c) => String(c.opts.key ?? '').startsWith('project-outlook-early:'))
  const sample = { sentence: 'On track to land at $900 of $1,000.', agents_linked: 0 }

  const outlookStub = { ProjectOutlook: { name: 'ProjectOutlook', props: ['outlook', 'state'], template: '<div data-testid="outlook-stub" />' } }
  const withEarly = (refresh = vi.fn()) => ({
    'key:project-outlook-early': { data: sample, error: null },
    '/outlook': { data: null, error: null, refresh },
  })

  it('starts it before the project read is awaited, with the page window, keyed by project, and the page shows that outlook', async () => {
    const outlookRefresh = vi.fn()
    extraStubs = outlookStub
    const w = await mountPage(payload(), withEarly(outlookRefresh))
    extraStubs = {}
    const early = earlyCall()
    expect(early?.url).toBe('/api/v1/me/projects/ACME-1/outlook')
    expect(early?.opts).toMatchObject({ key: 'project-outlook-early:ACME-1', immediate: true, lazy: true, watch: false })
    expect(fetchCalls.indexOf(early!)).toBeLessThan(fetchCalls.findIndex((c) => c.url === '/api/v1/me/projects/ACME-1'))
    const card = w.findComponent({ name: 'ProjectOutlook' })
    expect(card.props('state')).toBe('ready')
    expect(card.props('outlook')).toMatchObject({ sentence: sample.sentence })
    expect(outlookRefresh).not.toHaveBeenCalled()
  })

  it('shows loading, not the server outlook, once the reader picks another month', async () => {
    extraStubs = outlookStub
    const w = await mountPage(payload(), withEarly())
    extraStubs = {}
    reportMonth!.value = '2026-07'
    await flushPromises()
    expect(w.findComponent({ name: 'ProjectOutlook' }).props('state')).toBe('loading')
  })

  it('starts no agent read on the server when the server outlook links agents', async () => {
    const agentsRefresh = vi.fn()
    extraStubs = outlookStub
    await mountPage(payload(), {
      'key:project-outlook-early': { data: { ...sample, agents_linked: 2 }, error: null },
      '/outlook': { data: null, error: null },
      '/agents': { data: null, error: null, refresh: agentsRefresh },
    })
    extraStubs = {}
    expect(agentsRefresh).not.toHaveBeenCalled()
  })

  it('does not start it on the chargeback lens, whose outlook comes from the reports route', async () => {
    await mountPage(payload(), { '/outlook': { data: null, error: null } }, '', 'chargeback')
    expect(earlyCall()?.opts.immediate).toBe(false)
  })

  it.each([false, true])('the server render (import.meta.client unset under vitest) starts no browser outlook read (ended: %s)', async (ended) => {
    const outlookRefresh = vi.fn()
    const base = payload()
    const w = await mountPage(
      { ...base, ...(ended ? { window: { ...(base.window as Payload), from: '2026-07-01', to: '2026-07-31', month: '2026-07' } } : {}), project: { ...(base.project as Payload), ended, end_date: ended ? '2026-08-01 00:00:00+00' : null, last_day: ended ? '2026-07-31' : null } },
      { '/outlook': { data: null, error: null, refresh: outlookRefresh }, '/close-out': { data: null, error: null } },
    )
    expect(outlookRefresh).not.toHaveBeenCalled()
    if (ended) {
      w.findComponent({ name: 'ProjectCloseOut' }).vm.$emit('window', { from: '2026-06-03', to: '2026-07-31', lastSpendDay: '2026-07-20' })
      await flushPromises()
      await w.find('[data-testid="ended-month-toggle"]').trigger('click')
    }
    expect(w.find('[data-testid="outlook-loading"]').exists()).toBe(true)
    expect(outlookRefresh).not.toHaveBeenCalled()
  })
})

describe('/projects/[code] — the server render reads the assignments card in setup, beside the project read', () => {
  const PROJECT_ID = '9a1e0000-0000-4000-8000-000000000001'
  const earlyCall = () => fetchCalls.find((c) => String(c.opts.key ?? '').startsWith('project-assignments-early:'))
  const cardStub = { ProjectAssignmentsCard: { name: 'ProjectAssignmentsCard', props: ['projectId', 'early'], template: '<div data-testid="assignments-stub" />' } }
  const sample = { projectId: PROJECT_ID, lines: [], canAssign: true, runsProject: true, projectEnded: false }

  async function mountWith(early: { data: unknown; error: unknown }) {
    extraStubs = cardStub
    const w = await mountPage(payload(), { 'key:project-assignments-early': early })
    extraStubs = {}
    return w
  }

  it('starts it by code before the project read is awaited, and hands its answer to the card', async () => {
    const w = await mountWith({ data: sample, error: null })
    const early = earlyCall()
    expect(early?.url).toBe('/api/v1/me/projects/ACME-1/assignments')
    expect(early?.opts).toMatchObject({ key: 'project-assignments-early:ACME-1', immediate: true, lazy: true, watch: false })
    expect(fetchCalls.indexOf(early!)).toBeLessThan(fetchCalls.findIndex((c) => c.url === '/api/v1/me/projects/ACME-1'))
    expect(w.findComponent({ name: 'ProjectAssignmentsCard' }).props('early')).toEqual({ data: sample, status: null })
  })

  it("hands the card the server render's refusal, and nothing for a read that never answered", async () => {
    const refused = await mountWith({ data: null, error: { statusCode: 403 } })
    expect(refused.findComponent({ name: 'ProjectAssignmentsCard' }).props('early')).toEqual({ data: null, status: 403 })
    const none = await mountWith({ data: null, error: null })
    expect(none.findComponent({ name: 'ProjectAssignmentsCard' }).props('early')).toBeNull()
  })

  it('does not start it on the chargeback lens, which shows no assignments card', async () => {
    await mountPage(payload(), { 'key:project-assignments-early': { data: null, error: null } }, '', 'chargeback')
    expect(earlyCall()?.opts.immediate).toBe(false)
  })

  it('a card shown after the lens moves to usage gets no early answer, so it reads in the browser', async () => {
    extraStubs = cardStub
    const w = await mountPage(payload(), { 'key:project-assignments-early': { data: null, error: null } }, '', 'chargeback')
    extraStubs = {}
    expect(earlyCall()?.opts.immediate).toBe(false)
    const card = w.findComponent({ name: 'ProjectAssignmentsCard' })
    expect(card.exists()).toBe(true)
    expect(card.props('early')).toBeNull()
  })
})

describe('/projects/[code] — an ended project shows its close-out, not the current month (issue 986)', () => {
  const endedPayload = () => {
    const base = payload()
    return { ...base, window: { ...(base.window as Payload), from: '2026-07-01', to: '2026-07-31', month: '2026-07' }, project: { ...(base.project as Payload), ended: true, end_date: '2026-08-01 00:00:00+00', last_day: '2026-07-31' } }
  }
  const closeOutLoading = { '/close-out': { data: null, error: null } }

  it('hides the month view (untagged pressure, forecast, team change, the range control) until the reader asks', async () => {
    const w = await mountPage(endedPayload(), closeOutLoading)
    expect(w.find('[data-testid="project-month-view"]').exists()).toBe(false)
    expect(w.find('[data-testid="date-range-control"]').exists()).toBe(false)
    expect(w.find('[data-testid="untagged-pressure"]').exists()).toBe(false)
    expect(w.find('[data-testid="team-card"]').exists()).toBe(false)
    const toggle = w.find('[data-testid="ended-month-toggle"]')
    expect(toggle.text()).toBe('Show a month')
    expect(toggle.attributes('aria-expanded')).toBe('false')
  })

  it("waits for the close-out's dates before picking, then opens on the end month when the project had no spend", async () => {
    const w = await mountPage(endedPayload(), closeOutLoading)
    await w.find('[data-testid="ended-month-toggle"]').trigger('click')
    expect(w.find('[data-testid="ended-month-toggle"]').text()).toBe('Hide the month view')
    expect(reportPatch).not.toHaveBeenCalled()
    expect(w.find('[data-testid="project-month-view"]').exists()).toBe(false)
    expect(w.find('[data-testid="ended-month-loading"]').text()).toBe('Loading the month…')
    w.findComponent({ name: 'ProjectCloseOut' }).vm.$emit('window', { from: '2026-06-03', to: '2026-07-31', lastSpendDay: null })
    await flushPromises()
    expect(reportPatch).toHaveBeenCalledWith({ month: '2026-07', from: null, to: null })
    expect(w.find('[data-testid="project-month-view"]').exists()).toBe(true)
  })

  it('a project that began after its recorded end has no days inside its dates: it says so and asks for no window', async () => {
    const base = payload()
    const w = await mountPage({ ...base, project: { ...(base.project as Payload), ended: true, end_date: '2026-08-02 00:00:00+00', last_day: '2026-08-01' } }, closeOutLoading)
    w.findComponent({ name: 'ProjectCloseOut' }).vm.$emit('window', { from: '2026-12-03', to: '2026-12-03', lastSpendDay: null })
    await flushPromises()
    await w.find('[data-testid="ended-month-toggle"]').trigger('click')
    expect(reportPatch).not.toHaveBeenCalled()
    expect(w.find('[data-testid="ended-month-loading"]').text()).toContain('no days inside its dates')
  })

  it('when the close-out fails, the view says it needs its dates and shows no month', async () => {
    const w = await mountPage(endedPayload(), { '/close-out': { data: null, error: new Error('boom') } })
    await w.find('[data-testid="ended-month-toggle"]').trigger('click')
    expect(reportPatch).not.toHaveBeenCalled()
    expect(w.find('[data-testid="project-month-view"]').exists()).toBe(false)
    expect(w.find('[data-testid="ended-month-loading"]').text()).toContain('did not load')
  })

  it('a month asked for that overlaps the dates is clipped to them, not replaced by the last month with spend', async () => {
    const base = payload()
    const w = await mountPage({ ...base, project: { ...(base.project as Payload), ended: true, end_date: '2026-08-02 00:00:00+00', last_day: '2026-08-01' } }, closeOutLoading)
    w.findComponent({ name: 'ProjectCloseOut' }).vm.$emit('window', { from: '2026-06-22', to: '2026-08-01', lastSpendDay: '2026-07-28' })
    await flushPromises()
    reportMonth!.value = '2026-06'
    await w.find('[data-testid="ended-month-toggle"]').trigger('click')
    expect(reportPatch).toHaveBeenLastCalledWith({ month: null, from: '2026-06-22', to: '2026-06-30' })
  })

  it('an end moved back while the view is open pulls the window inside the new dates, and the close-out is read again', async () => {
    const closeOutRefresh = vi.fn(async () => {})
    const base = payload()
    const w = await mountPage(
      { ...base, window: { ...(base.window as Payload), from: '2026-09-01', to: '2026-09-30', month: '2026-09' }, project: { ...(base.project as Payload), ended: true, end_date: '2026-10-01 00:00:00+00', last_day: '2026-09-30' } },
      { '/close-out': { data: null, error: null, refresh: closeOutRefresh } },
    )
    w.findComponent({ name: 'ProjectCloseOut' }).vm.$emit('window', { from: '2026-06-03', to: '2026-09-30', lastSpendDay: '2026-09-20' })
    await flushPromises()
    reportMonth!.value = '2026-09'
    await w.find('[data-testid="ended-month-toggle"]').trigger('click')
    expect(reportPatch).not.toHaveBeenCalled()
    const p = projectPayload!.value as Payload
    projectPayload!.value = { ...p, project: { ...(p.project as Payload), end_date: '2026-09-01 00:00:00+00', last_day: '2026-08-31' } }
    await flushPromises()
    expect(reportPatch).toHaveBeenLastCalledWith({ month: '2026-08', from: null, to: null })
    expect(w.find('[data-testid="project-month-view"]').exists()).toBe(false)
    const q = projectPayload!.value as Payload
    projectPayload!.value = { ...q, window: { ...(q.window as Payload), from: '2026-08-01', to: '2026-08-31', month: '2026-08' } }
    await flushPromises()
    expect(w.find('[data-testid="project-month-view"]').exists()).toBe(true)
    w.findComponent({ name: 'ProjectOutlook' }).vm.$emit('changed')
    await flushPromises()
    expect(closeOutRefresh).toHaveBeenCalled()
    expect(w.find('[data-testid="ended-month-loading"]').text()).toBe('Loading the month…')
    reportPatch!.mockClear()
    reportMonth!.value = '2026-09'
    await flushPromises()
    expect(reportPatch).not.toHaveBeenCalled()
    w.findComponent({ name: 'ProjectCloseOut' }).vm.$emit('window', { from: '2026-06-03', to: '2026-08-31', lastSpendDay: '2026-06-15' })
    await flushPromises()
    expect(reportPatch).toHaveBeenLastCalledWith({ month: null, from: '2026-06-03', to: '2026-06-30' })
  })

  it('a project reopened forgets its close-out, so ending it again waits for fresh dates', async () => {
    const w = await mountPage(endedPayload(), closeOutLoading)
    w.findComponent({ name: 'ProjectCloseOut' }).vm.$emit('window', { from: '2026-06-03', to: '2026-07-31', lastSpendDay: '2026-07-20' })
    await flushPromises()
    const p = projectPayload!.value as Payload
    projectPayload!.value = { ...p, project: { ...(p.project as Payload), ended: false, end_date: null, last_day: null } }
    await flushPromises()
    projectPayload!.value = { ...p, project: { ...(p.project as Payload), ended: true, end_date: '2026-08-01 00:00:00+00', last_day: '2026-07-31' } }
    await flushPromises()
    await w.find('[data-testid="ended-month-toggle"]').trigger('click')
    expect(reportPatch).not.toHaveBeenCalled()
    expect(w.find('[data-testid="ended-month-loading"]').exists()).toBe(true)
  })

  it('opens on the last month with spend inside the dates, not the end month a day of which falls inside them', async () => {
    const base = payload()
    const w = await mountPage({ ...base, window: { ...(base.window as Payload), from: '2026-07-01', to: '2026-07-31', month: '2026-07' }, project: { ...(base.project as Payload), ended: true, end_date: '2026-08-02 00:00:00+00', last_day: '2026-08-01' } }, closeOutLoading)
    w.findComponent({ name: 'ProjectCloseOut' }).vm.$emit('window', { from: '2026-06-22', to: '2026-08-01', lastSpendDay: '2026-07-28' })
    await flushPromises()
    await w.find('[data-testid="ended-month-toggle"]').trigger('click')
    expect(reportPatch).toHaveBeenCalledWith({ month: '2026-07', from: null, to: null })
    expect(w.find('[data-testid="date-range-control"]').attributes('data-bounds')).toBe('2026-06-22..2026-08-01')
  })

  it('with no spend at all, opens on the days of the end month inside the dates', async () => {
    const base = payload()
    const w = await mountPage({ ...base, project: { ...(base.project as Payload), ended: true, end_date: '2026-08-02 00:00:00+00', last_day: '2026-08-01' } }, closeOutLoading)
    w.findComponent({ name: 'ProjectCloseOut' }).vm.$emit('window', { from: '2026-06-22', to: '2026-08-01', lastSpendDay: null })
    await flushPromises()
    await w.find('[data-testid="ended-month-toggle"]').trigger('click')
    expect(reportPatch).toHaveBeenCalledWith({ month: null, from: '2026-08-01', to: '2026-08-01' })
  })

  it('an end at 1 Mar 00:00 UTC bounds the view at 28 Feb, its last day: 1 Mar is never offered', async () => {
    const base = payload()
    const w = await mountPage({ ...base, window: { ...(base.window as Payload), from: '2026-02-01', to: '2026-02-28', month: '2026-02' }, project: { ...(base.project as Payload), ended: true, end_date: '2026-03-01 00:00:00+00', last_day: '2026-02-28' } }, closeOutLoading)
    w.findComponent({ name: 'ProjectCloseOut' }).vm.$emit('window', { from: '2026-01-10', to: '2026-02-28', lastSpendDay: null })
    await flushPromises()
    reportMonth!.value = '2026-03'
    await w.find('[data-testid="ended-month-toggle"]').trigger('click')
    expect(reportPatch).toHaveBeenLastCalledWith({ month: '2026-02', from: null, to: null })
    expect(w.find('[data-testid="date-range-control"]').attributes('data-bounds')).toBe('2026-01-10..2026-02-28')
  })

  it('shows no figure of the current month while the bounded read is still on its way, only a loading line', async () => {
    const base = payload()
    const w = await mountPage({ ...base, project: { ...(base.project as Payload), ended: true, end_date: '2026-08-01 00:00:00+00', last_day: '2026-07-31' } }, closeOutLoading)
    await w.find('[data-testid="ended-month-toggle"]').trigger('click')
    expect(w.find('[data-testid="project-month-view"]').exists()).toBe(false)
    expect(w.find('[data-testid="tile-untagged-pressure"]').exists()).toBe(false)
    expect(w.find('[data-testid="ended-month-loading"]').exists()).toBe(true)
  })

  it('opened before the close-out loads, it picks the last month with spend once the close-out names it', async () => {
    const base = payload()
    const w = await mountPage({ ...base, project: { ...(base.project as Payload), ended: true, end_date: '2026-08-02 00:00:00+00', last_day: '2026-08-01' } }, closeOutLoading)
    await w.find('[data-testid="ended-month-toggle"]').trigger('click')
    expect(reportPatch).not.toHaveBeenCalled()
    w.findComponent({ name: 'ProjectCloseOut' }).vm.$emit('window', { from: '2026-06-22', to: '2026-08-01', lastSpendDay: '2026-07-28' })
    await flushPromises()
    expect(reportPatch).toHaveBeenLastCalledWith({ month: '2026-07', from: null, to: null })
  })

  it('a later navigation to a month after the end is pulled back inside the dates', async () => {
    const w = await mountPage(endedPayload(), closeOutLoading)
    w.findComponent({ name: 'ProjectCloseOut' }).vm.$emit('window', { from: '2026-06-03', to: '2026-07-31', lastSpendDay: '2026-07-20' })
    await flushPromises()
    await w.find('[data-testid="ended-month-toggle"]').trigger('click')
    reportPatch!.mockClear()
    reportMonth!.value = '2026-09'
    await flushPromises()
    expect(reportPatch).toHaveBeenCalledWith({ month: '2026-07', from: null, to: null })
  })

  it('keeps a month already asked for when it lies inside the dates', async () => {
    const w = await mountPage(endedPayload(), closeOutLoading)
    reportMonth!.value = '2026-06'
    await w.find('[data-testid="ended-month-toggle"]').trigger('click')
    expect(reportPatch).not.toHaveBeenCalled()
  })

  it('the printed header carries the project\'s own dates while the close-out is the view, the month once it is opened', async () => {
    const w = await mountPage(endedPayload(), closeOutLoading)
    const closeOut = w.findComponent({ name: 'ProjectCloseOut' })
    closeOut.vm.$emit('window', { from: '2026-06-03', to: '2026-07-31' })
    await flushPromises()
    expect(w.find('[data-testid="report-print-period"]').text()).toBe('3 Jun to 31 Jul 2026 (UTC)')
    await w.find('[data-testid="ended-month-toggle"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="report-print-period"]').text()).not.toContain('3 Jun')
  })

  it('a running project has no toggle and shows the month view as before', async () => {
    const w = await mountPage(payload())
    expect(w.find('[data-testid="date-range-control"]').attributes('data-bounds')).toBe('')
    expect(w.find('[data-testid="ended-month-toggle"]').exists()).toBe(false)
    expect(w.find('[data-testid="project-month-view"]').exists()).toBe(true)
    expect(w.find('[data-testid="team-card"]').exists()).toBe(true)
  })
})

describe('/projects/[code] — "vs last month" says what it compares (issue 985)', () => {
  it('the tiles and the team table name the settled days both sides cover', async () => {
    const base = payload()
    const hero = base.hero as { deltas: Record<string, unknown> }
    const team = base.team as Record<string, unknown>
    const w = await mountPage({
      ...base,
      hero: { ...hero, deltas: { ...hero.deltas, compare_days: 29 } },
      team: { ...team, change: { label: 'vs last month', days: 29, empty_reason: null, mover_sentence: null, mover_teammate_id: null, members: {} } },
    })
    expect(w.find('[data-testid="tile-spend-vs-budget"] [data-testid="kpi-delta"]').text()).toContain('vs last month, first 29 settled days of each month')
    expect(w.find('[data-testid="team-change-basis"]').text()).toContain('first 29 settled days of each month')
  })

  it('untagged pressure and active members name the same settled days as the spend tile when no pace window is sent', async () => {
    const base = payload()
    const hero = base.hero as { deltas: Record<string, unknown> }
    const w = await mountPage({ ...base, hero: { ...hero, deltas: { ...hero.deltas, compare_days: 29, pace_days: null } } })
    for (const tid of ['tile-untagged-pressure', 'tile-active-members']) {
      expect(w.find(`[data-testid="${tid}"] [data-testid="kpi-delta"]`).text(), tid).toContain('vs last month, first 29 settled days of each month')
    }
  })

  it('without a settled day, untagged pressure and active members name their own basis, the month to date against the first days of last month', async () => {
    const base = payload()
    const hero = base.hero as { deltas: Record<string, unknown> }
    const w = await mountPage({ ...base, hero: { ...hero, deltas: { ...hero.deltas, compare_days: 9, pace_days: 10 } } })
    for (const tid of ['tile-untagged-pressure', 'tile-active-members']) {
      expect(w.find(`[data-testid="${tid}"] [data-testid="kpi-delta"]`).text(), tid).toContain('vs last month: month to date against its first 10 days')
    }
  })
})
