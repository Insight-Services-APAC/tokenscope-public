// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { defineComponent, ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { stubServerClock } from '../../helpers/server-clock'
import ProjectPage from '../../../app/pages/projects/[code].vue'
import StackedBars from '../../../app/components/charts/StackedBars.vue'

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
  viewer: { role: 'member', access: 'member', budget_allocation_id: null },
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
    { day: '2026-08-01', model: 'claude-fable-5', cost_usd: '150.00' },
    { day: '2026-08-02', model: 'claude-fable-5', cost_usd: '150.00' },
    { day: '2026-08-02', model: 'Copilot day-grain money', cost_usd: '100.00' },
  ],
  burn: {
    window_days: 30,
    from: '2026-07-12',
    settled_to: '2026-08-09',
    to: '2026-08-10',
    series_by_model: [
      { day: '2026-08-01', model: 'claude-fable-5', cost_usd: '150.00' },
      { day: '2026-08-02', model: 'claude-fable-5', cost_usd: '150.00' },
      { day: '2026-08-02', model: 'Copilot day-grain money', cost_usd: '100.00' },
    ],
    advisory_cost_usd: '0.00',
    advisory_basis: 'otel-aggregate-all-identities',
  },
  mix: {
    by_model: [
      { key: 'claude-fable-5', label: 'claude-fable-5', cost_usd: '300.00', tokens: 100, gap_reason: null },
      {
        key: '__null_model:provider-day-grain',
        label: 'Copilot day-grain money',
        cost_usd: '100.00',
        tokens: 0,
        gap_reason: 'provider-day-grain',
      },
    ],
    by_activity: [{ activity: 'feature-dev', cost_usd: '400.00', tokens: 10 }],
  },
  hero: {
    active_members: 4,
    assigned_members: 5,
    deltas: {
      basis: 'vs last month',
      empty_reason: null,
      spend_pct: 5.63,
      burn_pct: 5.63,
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
        cost_usd: '400.00',
        tokens: 100,
        active_days: 10,
        cost_per_active_day: '40.00',
        last_event: '2026-08-10T10:00:00Z',
      },
    ],
    member_count: 1,
    concentration_top2_share: 1,
  },
  untagged_pressure: { conversations: 3, cost_usd: '42.00', tokens: 0 },
  page_freshness: { aggregate_minutes_ago: 14 },
  providerStates: [{ vendor: 'anthropic', state: 'estimated', closeRun: false }],
  coverage: null,
  ...over,
})

const STUBS = {
  ProjectAssignmentsCard: true,
  UiPageHead: { template: '<div><slot name="actions" /></div>' },
  UiCard: { template: '<div><slot /></div>' },
  UiBadge: { template: '<span><slot /></span>' },
  UiEyebrow: { template: '<div><slot /></div>' },
  UiEmptyState: true,
  NuxtLink: { props: ['to'], template: '<a><slot /></a>' },
  DateRangeControl: { template: '<div data-testid="date-range-control" />' },
  ChartRankedBar: { props: ['rows'], template: '<div />' },
}

const TODAY = '2026-08-10T12:00:00Z'
const fmtUsd = (v: string | number) => `$${Number(v).toFixed(2)}`
const fmtPct = (v: number) => `${Math.round(v * 100)}%`
const fmtTokens = (v: number) => String(v)
const fmtTimeAgo = () => 'just now'

async function mountPage(data: Payload) {
  stubServerClock(TODAY)
  vi.stubGlobal('fmtUsd', fmtUsd)
  vi.stubGlobal('fmtPct', fmtPct)
  vi.stubGlobal('fmtTokens', fmtTokens)
  vi.stubGlobal('fmtTimeAgo', fmtTimeAgo)
  vi.stubGlobal('useRoute', () => ({ params: { code: 'ACME-1' }, query: {} }))
  vi.stubGlobal('useRouter', () => ({ replace: vi.fn() }))
  vi.stubGlobal('useSession', () => ({ session: ref({ teammateId: 't1' }), ensure: async () => {} }))
  vi.stubGlobal('useReportState', () => ({
    month: ref<string | null>(null),
    from: ref<string | null>(null),
    to: ref<string | null>(null),
    patch: vi.fn(),
  }))
  vi.stubGlobal('usePersonalLens', () => ref<'usage' | 'chargeback'>('usage'))
  vi.stubGlobal('useFetch', () => ({ data: ref(data), pending: ref(false), error: ref(null) }))
  const Parent = defineComponent({
    components: { ProjectPage },
    template: '<Suspense><ProjectPage /></Suspense>',
  })
  const w = mount(Parent, {
    global: {
      stubs: STUBS,
      components: { ChartsStackedBars: StackedBars },
      mocks: { fmtUsd, fmtPct, fmtTokens, fmtTimeAgo },
    },
  })
  await flushPromises()
  return w
}

beforeEach(() => stubServerClock(TODAY))
afterEach(() => vi.unstubAllGlobals())

describe('/projects/{code} — the spark spans the month on DAY 1 (T7)', () => {
  it('draws one point and the rest of the month as dots', async () => {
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
      }),
    )
    const tile = w.find('[data-testid="tile-spend-vs-budget"]')
    expect(tile.find('[data-testid="month-spark-endpoint"]').exists()).toBe(true)
    expect(tile.findAll('[data-testid="month-spark-dot"]')).toHaveLength(30)
    expect(w.find('[data-testid="project-hero-band"]').text()).not.toContain('not enough days yet')
  })

  it('a custom range draws no dots — a range has no month ahead', async () => {
    const w = await mountPage(
      payload({
        window: {
          from: '2026-07-10',
          to: '2026-08-05',
          is_month: false,
          month: null,
          days_elapsed: 27,
          days_in_window: 27,
        },
      }),
    )
    const tile = w.find('[data-testid="tile-spend-vs-budget"]')
    expect(tile.find('[data-testid="month-spark"]').exists()).toBe(true)
    expect(tile.findAll('[data-testid="month-spark-dot"]')).toHaveLength(0)
  })
})

describe('/projects/{code} — the pace pill qualifies the budget sentence (T10)', () => {
  it('renders INSIDE the sub line, beside "40% of $1,000.00"', async () => {
    const w = await mountPage(payload())
    const pill = w.find('[data-testid="proj-pace-pill"]')
    expect(pill.exists()).toBe(true)
    const line = pill.element.parentElement!.textContent ?? ''
    expect(line).toContain('40% of $1000.00')
    expect(line).not.toContain('SPEND VS BUDGET')
  })
})

describe('/projects/{code} — the month-on-month appears ONCE (T11)', () => {
  it('Burn/day carries no delta and NAMES why', async () => {
    const w = await mountPage(payload())
    const burn = w.find('[data-testid="tile-burn-per-day"]')
    expect(burn.find('[data-testid="kpi-delta"]').exists()).toBe(false)
    expect(burn.find('[data-testid="kpi-delta-empty"]').text()).toBe(
      'Changes by the same amount as spend, because both periods have the same number of days.',
    )
  })

  it('the figure itself appears exactly once across the four tiles', async () => {
    const w = await mountPage(payload())
    const row = w.find('[data-testid="project-hero-band"]').text()
    expect(row.match(/563%/g) ?? []).toHaveLength(1)
    expect(w.find('[data-testid="tile-spend-vs-budget"]').text()).toContain('563%')
  })

  it('still shows the burn FIGURE — only the duplicate delta left', async () => {
    const w = await mountPage(payload())
    expect(w.find('[data-testid="tile-burn-per-day"]').text()).toContain('$40.00')
  })
})

describe('/projects/{code} — Daily burn is 150px, fixed (T12)', () => {
  it('asks the chart for the prototype height, in pixels', async () => {
    const w = await mountPage(payload())
    const svg = w.find('[data-testid="burn-card"] svg')
    expect(svg.attributes('style')).toContain('height: 150px')
    expect(svg.attributes('preserveAspectRatio')).toBe('none')
  })
})

describe('/projects/{code} — the remainder leaves the model legend (T13)', () => {
  it('names it in the coverage register, with its money', async () => {
    const w = await mountPage(payload())
    const note = w.find('[data-testid="stacked-bars-remainder-note"]')
    expect(note.exists()).toBe(true)
    expect(note.text()).toContain('Copilot day-grain money')
    expect(note.text()).toContain('$100.00')
  })

  it('the legend beside it names models only', async () => {
    const w = await mountPage(payload())
    const legend = w
      .find('[data-testid="stacked-bars"]')
      .findAll('span.inline-flex')
      .map((n) => n.text())
    expect(legend).toHaveLength(1)
    expect(legend[0]).not.toContain('day-grain')
  })
})
