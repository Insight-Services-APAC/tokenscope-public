// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { defineComponent, ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { stubServerClock } from '../../helpers/server-clock'
import ProjectPage from '../../../app/pages/projects/[code].vue'

type Payload = Record<string, unknown>

const CLIENT_TODAY = '2026-08-10T12:00:00Z'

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
    { day: '2026-08-02', model: 'claude-fable-5', cost_usd: '40.00' },
    { day: '2026-08-09', model: 'claude-fable-5', cost_usd: '30.00' },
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
      { key: 'claude-fable-5', label: 'claude-fable-5', cost_usd: '400.00', tokens: 100, gap_reason: null },
    ],
    by_activity: [{ activity: 'feature-dev', cost_usd: '400.00', tokens: 10 }],
  },
  hero: {
    active_members: 2,
    assigned_members: 2,
    deltas: {
      basis: 'vs last month',
      empty_reason: null,
      spend_pct: 0.18,
      burn_pct: 0.06,
      active_members_abs: 1,
      untagged_pct: null,
    },
  },
  lane_coverage: {
    otel_usd: '400.00',
    reconciled_usd: '0.00',
    assigned_usd: '0.00',
    assigned_people: 0,
    member_ingest_only_usd: '0.00',
    member_ingest_only_tools: [],
  },
  team: { members: [], assigned: [], assigned_usd: '0.00', assigned_people: 0, member_count: 0, concentration_top2_share: null },
  untagged_pressure: { conversations: 0, cost_usd: '0.00', tokens: 0 },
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
  InfoDot: true,
  UsageWindowToggle: true,
  NuxtLink: { props: ['to'], template: '<a><slot /></a>' },
  DateRangeControl: { template: '<div />' },
  ChartSparkline: true,
  ChartRankedBar: true,
  ModelSplitPanel: true,
  CcHeaderNotes: true,
  ExportCsvButton: true,
  DrillName: true,
  ChartsStackedBars: {
    props: ['rows', 'keyOrder', 'windowDays', 'endDay', 'partialDay'],
    template:
      '<div data-testid="bars" :data-end-day="endDay" :data-partial-day="partialDay" :data-window-days="windowDays" :data-key-order="(keyOrder || []).join(\',\')" />',
  },
  ScopeKpiTile: {
    props: ['label', 'spark', 'sparkSpan', 'sparkPartial'],
    template:
      '<div :data-testid="`tile-${label}`" :data-spark="(spark || []).join(\',\')" :data-spark-partial="String(sparkPartial)" />',
  },
}

const fmtUsd = (v: string | number) => `$${Number(v).toFixed(2)}`
const fmtPct = (v: number) => `${Math.round(v * 100)}%`
const fmtTokens = (v: number) => String(v)
const fmtTimeAgo = () => 'just now'

async function mountPage(data: Payload, clockAt = CLIENT_TODAY) {
  stubServerClock(clockAt)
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
    src: ref<string | null>(null),
    patch: vi.fn(),
  }))
  vi.stubGlobal('usePersonalLens', () => ref<'usage' | 'chargeback'>('usage'))
  vi.stubGlobal('useFetch', () => ({
    data: ref(data),
    pending: ref(false),
    error: ref(null),
    refresh: vi.fn(),
  }))
  const Parent = defineComponent({
    components: { ProjectPage },
    template: '<Suspense><ProjectPage /></Suspense>',
  })
  const w = mount(Parent, {
    global: { stubs: STUBS, mocks: { fmtUsd, fmtPct, fmtTokens, fmtTimeAgo } },
  })
  await flushPromises()
  return w
}

afterEach(() => vi.unstubAllGlobals())

describe('T-A — the burn axis is re-derived from the burn payload', () => {
  it('takes both marks from the burn block — settled_to and to, not /clock', async () => {
    const w = await mountPage(payload())
    const bars = w.find('[data-testid="bars"]')
    expect(bars.attributes('data-end-day')).toBe('2026-08-09')
    expect(bars.attributes('data-partial-day')).toBe('2026-08-10')
  })

  it('follows settled_to when the server edge is NOT simply today minus one', async () => {
    const w = await mountPage(
      payload({
        burn: {
          window_days: 30,
          from: '2026-07-10',
          settled_to: '2026-08-07',
          to: '2026-08-10',
          series_by_model: [{ day: '2026-08-02', model: 'claude-fable-5', cost_usd: '40.00' }],
          advisory_cost_usd: '0.00',
          advisory_basis: 'otel-aggregate-all-identities',
        },
      }),
    )
    expect(w.find('[data-testid="bars"]').attributes('data-end-day')).toBe('2026-08-07')
  })

  it('a clock read one day BEHIND the payload does not move the axis', async () => {
    const w = await mountPage(payload(), '2026-08-09T23:59:50Z')
    const bars = w.find('[data-testid="bars"]')
    expect(bars.attributes('data-end-day')).toBe('2026-08-09')
    expect(bars.attributes('data-partial-day')).toBe('2026-08-10')
  })

  it('the window length is the SERVER-echoed one, so axis and series span alike', async () => {
    const w = await mountPage(payload())
    expect(w.find('[data-testid="bars"]').attributes('data-window-days')).toBe('30')
  })
})

describe('T-B — the hero spark stops at the settled edge', () => {
  it('zero-fills the settled days only — today is not padded in', async () => {
    const w = await mountPage(payload())
    const spark = w.find('[data-testid^="tile-"]').attributes('data-spark')!.split(',')
    expect(spark).toHaveLength(9)
    expect(spark[1]).toBe('40')
    expect(spark[8]).toBe('30')
    expect(w.find('[data-testid^="tile-"]').attributes('data-spark-partial')).toBe('false')
  })

  it('admits today when it CARRIES data, and says it is partial', async () => {
    const w = await mountPage(
      payload({
        series_by_model: [
          { day: '2026-08-09', model: 'claude-fable-5', cost_usd: '30.00' },
          { day: '2026-08-10', model: 'claude-fable-5', cost_usd: '7.00' },
        ],
      }),
    )
    const tile = w.find('[data-testid^="tile-"]')
    const spark = tile.attributes('data-spark')!.split(',')
    expect(spark).toHaveLength(10)
    expect(spark[9]).toBe('7')
    expect(tile.attributes('data-spark-partial')).toBe('true')
  })

  it('a clock read one day BEHIND the payload does not shorten the spark', async () => {
    const w = await mountPage(payload(), '2026-08-09T23:59:50Z')
    const tile = w.find('[data-testid^="tile-"]')
    expect(tile.attributes('data-spark')!.split(',')).toHaveLength(9)
    expect(tile.attributes('data-spark-partial')).toBe('false')
  })

  it('a clock read one day AHEAD of the payload does not invent a day either', async () => {
    const w = await mountPage(payload(), '2026-08-11T00:00:10Z')
    const tile = w.find('[data-testid^="tile-"]')
    expect(tile.attributes('data-spark')!.split(',')).toHaveLength(9)
    expect(tile.attributes('data-spark-partial')).toBe('false')
  })

  it('a PAST month runs to its own end and is not partial', async () => {
    const w = await mountPage(
      payload({
        window: {
          from: '2026-06-01',
          to: '2026-06-30',
          is_month: true,
          month: '2026-06',
          days_elapsed: 30,
          days_in_window: 30,
        },
        series_by_model: [{ day: '2026-06-30', model: 'claude-fable-5', cost_usd: '5.00' }],
      }),
    )
    const tile = w.find('[data-testid^="tile-"]')
    expect(tile.attributes('data-spark')!.split(',')).toHaveLength(30)
    expect(tile.attributes('data-spark-partial')).toBe('false')
  })
})

describe('T-C — advisory spend: NULL is not a measured zero', () => {
  const withAdvisory = (advisory_cost_usd: string | null, advisory_uncovered_days = 0) =>
    payload({
      burn: {
        window_days: 30,
        from: '2026-07-12',
        settled_to: '2026-08-09',
        to: '2026-08-10',
        series_by_model: [{ day: '2026-08-02', model: 'claude-fable-5', cost_usd: '40.00' }],
        advisory_cost_usd,
        advisory_uncovered_days,
        advisory_basis: 'otel-aggregate-all-identities',
      },
    })

  it('says the figure is UNAVAILABLE when the server sends null', async () => {
    const w = await mountPage(withAdvisory(null))
    const el = w.find('[data-testid="burn-advisory-unavailable"]')
    expect(el.exists()).toBe(true)
    expect(el.text()).toContain('Not zero: unmeasured')
    expect(w.find('[data-testid="burn-advisory"]').exists()).toBe(false)
  })

  it('a MEASURED zero still renders nothing — the mirror defect stays closed', async () => {
    const w = await mountPage(withAdvisory('0.00'))
    expect(w.find('[data-testid="burn-advisory"]').exists()).toBe(false)
    expect(w.find('[data-testid="burn-advisory-unavailable"]').exists()).toBe(false)
  })

  it('a real figure states its money AND the population it sums over', async () => {
    const w = await mountPage(withAdvisory('318.90'))
    const el = w.find('[data-testid="burn-advisory"]')
    expect(el.text()).toContain('$318.90')
    expect(el.attributes('title')).toContain('does not record who each session belongs to')
    expect(el.attributes('title')).toContain('not part of the bars above')
  })
})

describe('T-C2 — a PARTIALLY materialised rollup is not a window total', () => {
  const withAdvisory = (usd: string | null, uncovered: number) =>
    payload({
      burn: {
        window_days: 30,
        from: '2026-07-12',
        settled_to: '2026-08-09',
        to: '2026-08-10',
        series_by_model: [{ day: '2026-08-02', model: 'claude-fable-5', cost_usd: '40.00' }],
        advisory_cost_usd: usd,
        advisory_uncovered_days: uncovered,
        advisory_basis: 'otel-aggregate-all-identities',
      },
    })

  it('a COVERED window still says what period the figure is of', async () => {
    const el = (await mountPage(withAdvisory('318.90', 0))).find('[data-testid="burn-advisory"]')
    expect(el.text()).toContain('of the last 30 days')
  })

  it('an INCOMPLETE window drops the period claim and names the gap', async () => {
    const el = (await mountPage(withAdvisory('318.90', 4))).find('[data-testid="burn-advisory"]')
    expect(el.text()).toContain('$318.90')
    expect(el.text()).not.toContain('of the last 30d is advisory')
    expect(el.text()).toContain('4 spending days')
  })

  it('says "day", singular, when exactly one is missing', async () => {
    const el = (await mountPage(withAdvisory('318.90', 1))).find('[data-testid="burn-advisory"]')
    expect(el.text()).toContain('1 spending day')
    expect(el.text()).not.toContain('spending days')
  })
})
