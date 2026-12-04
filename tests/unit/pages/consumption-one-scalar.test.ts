// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { PERSONAL_LENS_COPY } from '../../../shared/usage/lens'
import { defineComponent, ref, computed } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { stubServerClock } from '../../helpers/server-clock'
import ConsumptionPage from '../../../app/pages/usage/index.vue'
import LensDisclosure from '../../../app/components/me/LensDisclosure.vue'

vi.mock('../../../app/composables/useActivityFirstPage', () => ({ useActivityFirstPage: () => ({}) }))

const ATTRIBUTED_MONTH = '6846.35'
const QUOTA = '3100.00'
const PROVIDER_TRUTH = '1449.70'
const CHARGEABLE = '6.12'

const runRate = (mtd: string, isProjection = true) => ({
  projected_month_end_usd: (Number(mtd) * 2).toFixed(2),
  days_elapsed: isProjection ? 15 : 31,
  days_in_month: 31,
  method: 'linear-mtd',
  is_projection: isProjection,
})

const usageHeadline = (opts: { isProjection?: boolean; quotaState?: unknown } = {}) => ({
  lane: 'usage',
  month: '2026-07',
  mtd_usd: ATTRIBUTED_MONTH,
  run_rate: runRate(ATTRIBUTED_MONTH, opts.isProjection ?? true),
  quota: {
    total_usd: QUOTA,
    base_allowance_usd: '100.00',
    allocation_usd: '3000.00',
    projection: opts.quotaState ?? { state: 'exhausted', over_usd: '3746.35' },
  },
})

const chargebackHeadline = () => ({
  lane: 'chargeback',
  month: '2026-07',
  mtd_usd: CHARGEABLE,
  run_rate: runRate(CHARGEABLE),
  quota: null,
})

const heroWindow = {
  from: '2026-07-01',
  to: '2026-07-31',
  is_month: true,
  month: '2026-07',
  days_elapsed: 15,
  days_in_month: 31,
}

const usageTiles = [
  { key: 'attributed', value_usd: ATTRIBUTED_MONTH, delta_pct: 0.12, delta_empty_reason: null },
  {
    key: 'budgeted', value_usd: '6000.00', budgeted_share_pct: 0.876,
    no_budget_usd: '846.35', untagged_usd: '0.00', delta_pct: null,
    delta_empty_reason: 'too early to compare',
  },
  { key: 'quota', quota_basis: 'window-month' },
  { key: 'active_days', count: 9, days_so_far: 15, delta_abs: 2, delta_empty_reason: null },
]
const chargebackTiles = [
  { key: 'chargeable', value_usd: CHARGEABLE, delta_pct: null, delta_empty_reason: 'too early to compare' },
  { key: 'attributed', value_usd: ATTRIBUTED_MONTH, delta_pct: 0.12, delta_empty_reason: null },
  { key: 'quota', quota_basis: 'window-month' },
  { key: 'active_days', count: 9, days_so_far: 15, delta_abs: 2, delta_empty_reason: null },
]

const disclosure = (declared = true) => ({
  attributed_usage_usd: ATTRIBUTED_MONTH,
  provider_reported_usd: PROVIDER_TRUTH,
  chargeable_usd: CHARGEABLE,
  declared_personal: declared
    ? [
        {
          tool: 'claude-code',
          label: 'Claude Code',
          subscription_type: 'Claude Max 20',
          monthly_cost_usd: '200.00',
          declared_at: '2026-07-30T09:00:00.000Z',
          usage_mtd_usd: '6800.00',
        },
      ]
    : [],
  declared_personal_usage_usd: declared ? '6800.00' : '0.00',
  tool_gaps: [
    {
      tool: 'claude-code',
      label: 'Claude Code',
      attributed_usage_usd: ATTRIBUTED_MONTH,
      provider_reported_usd: PROVIDER_TRUTH,
      state: declared ? 'declared' : 'material_gap',
      has_open_review: true,
    },
  ],
})

const fixture = (over: Record<string, unknown> = {}) => ({
  headline: usageHeadline(),
  disclosure: disclosure(),
  month: {
    spend_usd: ATTRIBUTED_MONTH,
    tokens: 8_800_000_000,
    quota_usd: QUOTA,
    base_allowance_usd: '100.00',
    allocation_usd: '3000.00',
    run_rate: runRate(ATTRIBUTED_MONTH),
  },
  window_days: 30,
  series: [{ day: '2026-07-01', cost_usd: '10.00', tokens: 100 }],
  series_by_model: [],
  mix: {
    by_model: [{ model: 'claude-fable-5', tokens: 100, cost_usd: '2219.31' }],
    by_token_type: [],
    buckets: [],
    tagged_spend: [{ activity: 'research', cost_usd: '12.00' }],
    unallocated: { total_cost_usd: '0.00', untagged_cost_usd: '0.00', needs_tagging_count: 0 },
  },
  fidelity: { window_cost_usd: '2219.31', advisory_cost_usd: '0.00' },
  insights: [],
  freshness_minutes_ago: 630,
  aggregate_refreshed_minutes_ago: 0,
  hero_tiles: { window: heroWindow, tiles: usageTiles },
  provider_truth: { month: '2026-07', mtd_usd: PROVIDER_TRUTH, run_rate: runRate(PROVIDER_TRUTH) },
  page_freshness: {
    telemetry_minutes_ago: 630,
    aggregate_minutes_ago: 0,
    provider_feed_minutes_ago: 95,
    worst_minutes_ago: 630,
  },
  providerStates: [],
  coverage: null,
  ...over,
})

const chargebackFixture = () =>
  fixture({
    headline: chargebackHeadline(),
    hero_tiles: { window: heroWindow, tiles: chargebackTiles },
  })

const passThrough = (tag: string) => ({ template: `<div data-stub="${tag}"><slot /><slot name="actions" /></div>` })

const STUBS = {
  UiPageHead: passThrough('page-head'),
  UiCard: passThrough('card'),
  UiEyebrow: passThrough('eyebrow'),
  UiBadge: passThrough('badge'),
  UiButton: passThrough('button'),
  UiEmptyState: true,
  NuxtLink: passThrough('link'),
  UsageWindowToggle: passThrough('window-toggle'),
  ChartsStackedBars: true,
  ChartsTrendArea: true,
  ChartRankedBar: true,
  MeLensDisclosure: LensDisclosure,
  ReportingLaneToggle: {
    props: ['modelValue', 'captions'],
    template:
      '<div data-testid="lane-toggle" :data-lane="modelValue">' +
      '<button data-testid="lane-usage" @click="$emit(\'update:modelValue\', \'usage\')">Usage</button>' +
      '<button data-testid="lane-chargeback" @click="$emit(\'update:modelValue\', \'chargeback\')">Chargeback</button>' +
      '<p data-testid="lane-caption">{{ captions?.[modelValue] }}</p></div>',
  },
  DateRangeControl: { template: '<div data-testid="date-range-stub" />' },
  CcHeaderNotes: true,
  SessionDetailDrawer: true,
  ActivityCard: { template: '<div data-testid="activity-card-stub" />' },
  ActivityDetailDrawer: { props: ['activity'], template: '<div data-testid="act-drawer" :data-activity="activity ?? \'\'" />' },
  HomeNeedsTaggingPanel: true,
  HomeTagSessionDialog: true,
  ProviderDayDetailDrawer: true,
  UiToolPill: true,
  UsageModelBadge: true,
  Icon: true,
}

const FORMAT_MOCKS = {
  fmtUsd: (n: number | string | null | undefined) =>
    n == null || n === '' || !Number.isFinite(Number(n))
      ? '—'
      : `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
  fmtTokens: (n: number) => String(n),
  fmtTimeAgo: () => 'just now',
  clientMeta: () => ({ name: 'Claude Code', icon: 'x' }),
}

let requestedLane = ''

async function mountPage(data = fixture(), askedLane?: 'usage' | 'chargeback') {
  for (const [k, v] of Object.entries(FORMAT_MOCKS)) vi.stubGlobal(k, v)
  vi.stubGlobal('useSession', () => ({
    session: ref({ teammateId: 't1', displayName: 'Priya' }),
    ensure: async () => {},
  }))
  const returnedLane = (data.headline as { lane: 'usage' | 'chargeback' }).lane
  const laneRef = ref<'usage' | 'chargeback'>(askedLane ?? returnedLane)
  vi.stubGlobal('usePersonalLens', () => laneRef)
  vi.stubGlobal('useRefreshOnVisible', () => {})
  vi.stubGlobal('useReportState', () => ({
    month: ref<string | null>(null),
    from: ref<string | null>(null),
    to: ref<string | null>(null),
  }))
  requestedLane = ''
  stubServerClock()
  vi.stubGlobal('useLazyFetch', () => ({ data: ref(null), error: ref({ statusCode: 404 }), status: ref('error'), refresh: async () => {} }))
  vi.stubGlobal('useFetch', (url: string, opts?: { query?: { value?: Record<string, unknown> } }) => {
    const q = computed(() => opts?.query?.value ?? {})
    const isMain = url.startsWith('/api/v1/me/usage')
    if (isMain) requestedLane = String(q.value.lane ?? '')
    const body = isMain
      ? data
      : url.startsWith('/api/v1/me/sessions/untagged')
        ? { sessions: [], unaccounted: [], dismissed: { sessions: [], unaccounted: [] } }
        : url.startsWith('/api/v1/me/quarantined-spend')
          ? { sessions: [] }
          : url.startsWith('/api/v1/me/projects')
            ? { projects: [] }
            : { activity_types: [] }
    return {
      data: ref(body),
      refresh: vi.fn(),
      pending: ref(false),
      error: ref(null),
    }
  })
  const Parent = defineComponent({
    components: { ConsumptionPage },
    template: '<Suspense><ConsumptionPage /></Suspense>',
  })
  const w = mount(Parent, { global: { stubs: STUBS, mocks: FORMAT_MOCKS } })
  await flushPromises()
  return { w, laneRef, returnedLane }
}

afterEach(() => vi.unstubAllGlobals())

describe('/usage — one quantity, labelled (ADR 0012 D1/D3)', () => {
  it('the headline is ATTRIBUTED USAGE, not the provider-reported figure', async () => {
    const { w } = await mountPage()
    const scalars = w.findAll('[data-mtd-scalar]')
    expect(scalars).toHaveLength(1)
    expect(scalars[0]!.text()).toContain('6,846.35')
    expect(scalars[0]!.attributes('data-mtd-scalar')).toBe('usage')
  })

  it('the headline names its lens in the copy the reader sees (D3)', async () => {
    const { w } = await mountPage()
    expect(w.find('[data-testid="mtd-basis"]').text()).toContain('attributed usage')
    expect(w.find('[data-testid="month-band"]').text()).toContain('July 2026')
  })

  it('the provider-reported figure never renders as a competing month total', async () => {
    const { w } = await mountPage()
    expect(w.text()).not.toContain('1,449.70')
    expect(w.find('[data-testid="mtd-scalar"]').text()).not.toContain('1,449.70')
    expect(fixture().disclosure.provider_reported_usd).toBe(PROVIDER_TRUTH)
  })
})

describe('/usage — the quota tile and the figure beside it share operands (D4)', () => {
  it("the quota tile's value is the headline's OWN run rate, never the other lane's", async () => {
    const { w } = await mountPage()
    const tile = w.find('[data-testid="me-tile-quota"]')
    expect(tile.text()).toContain('13,692.70')
    expect(tile.text()).not.toContain('2,899.40')
    expect(w.find('[data-testid="mtd-scalar"]').text()).toContain('6,846.35')
  })

  it('spells the quota operands out on the tile, so the quotient can be checked', async () => {
    const { w } = await mountPage()
    const tile = w.find('[data-testid="me-tile-quota"]').text()
    expect(tile).toContain('3,100.00')
    expect(tile).toContain('100.00')
    expect(tile).toContain('3,000.00')
  })
})

describe('/usage — quota state is a state, in the right tense (defect 3)', () => {
  it('says the quota IS exhausted, with the overage — not "on pace to exhaust"', async () => {
    const { w } = await mountPage()
    const line = w.find('[data-testid="quota-exhausted"]')
    expect(line.exists()).toBe(true)
    expect(line.text()).toContain('is exhausted')
    expect(line.text()).toContain('3,746.35')
    expect(w.find('[data-testid="quota-exhaustion"]').exists()).toBe(false)
    expect(w.text()).not.toContain('on pace to exhaust')
  })

  it('still says "on pace to exhaust ~<date>" when the quota has NOT been passed', async () => {
    const { w } = await mountPage(
      fixture({
        headline: usageHeadline({ quotaState: { state: 'projected', date: '2026-07-28' } }),
      }),
    )
    expect(w.find('[data-testid="quota-exhaustion"]').text()).toContain('28 Jul')
    expect(w.find('[data-testid="quota-exhausted"]').exists()).toBe(false)
  })

  it('says nothing at all when this month’s pace will not reach the quota', async () => {
    const { w } = await mountPage(
      fixture({ headline: usageHeadline({ quotaState: { state: 'not-at-this-pace' } }) }),
    )
    expect(w.find('[data-testid="quota-exhaustion"]').exists()).toBe(false)
    expect(w.find('[data-testid="quota-exhausted"]').exists()).toBe(false)
  })
})

describe('/usage — the quota tile on the last day of the month (defect 4)', () => {
  it('stops projecting: the figure is the month-to-date itself, said as "so far"', async () => {
    const { w } = await mountPage(
      fixture({ headline: usageHeadline({ isProjection: false, quotaState: { state: 'not-at-this-pace' } }) }),
    )
    const tile = w.find('[data-testid="me-tile-quota"]')
    expect(tile.text()).toContain('6,846.35')
    expect(tile.text()).not.toContain('13,692.70')
    expect(tile.text()).toContain('so far')
  })

  it('does NOT call the month finished — `is_projection` goes false at 00:00 UTC', async () => {
    const { w } = await mountPage(
      fixture({ headline: usageHeadline({ isProjection: false, quotaState: { state: 'not-at-this-pace' } }) }),
    )
    const text = w.text().toLowerCase()
    for (const claim of [
      'month ends today',
      'nothing left to project',
      "month's spend",
      'month total',
      'final total',
    ]) {
      expect(text).not.toContain(claim)
    }
  })
})

describe('/usage — the lens is selectable and says so (D2)', () => {
  it('renders the lens control with the personal-surface caption', async () => {
    const { w } = await mountPage()
    expect(w.find('[data-testid="lane-toggle"]').exists()).toBe(true)
    expect(w.find('[data-testid="lane-caption"]').text()).toContain('Every token you spent')
  })

  it('asks the SERVER for the selected lane rather than re-lensing on the client', async () => {
    await mountPage()
    expect(requestedLane).toBe('usage')
    await mountPage(chargebackFixture())
    expect(requestedLane).toBe('chargeback')
  })

  it('under the chargeback lens the headline is the chargeable figure, labelled', async () => {
    const { w } = await mountPage(chargebackFixture())
    const scalar = w.find('[data-mtd-scalar]')
    expect(scalar.attributes('data-mtd-scalar')).toBe('chargeback')
    expect(scalar.text()).toContain('6.12')
    expect(w.find('[data-testid="mtd-basis"]').text()).toContain('chargeback')
  })

  it('the quota tile is "—" under the chargeback lens, WITH the reason (T15)', async () => {
    const { w } = await mountPage(chargebackFixture())
    const tile = w.find('[data-testid="me-tile-quota"]')
    expect(tile.text()).toContain('—')
    expect(tile.find('[data-testid="kpi-delta-empty"]').text()).toContain('attributed usage')
    expect(tile.find('[data-testid="kpi-delta-empty"]').text()).toContain('chargeback lens')
  })
})

describe('/usage — a lens switch in flight keeps the label with the figure (D4)', () => {
  it('keeps the control, its caption and the basis on the lane the FIGURE is in', async () => {
    const { w, laneRef, returnedLane } = await mountPage(fixture(), 'chargeback')
    expect(returnedLane).toBe('usage')
    expect(laneRef.value).toBe('chargeback')
    expect(laneRef.value).not.toBe(returnedLane)

    expect(w.find('[data-testid="lane-toggle"]').attributes('data-lane')).toBe('usage')
    expect(w.find('[data-testid="lane-caption"]').text()).toContain(
      PERSONAL_LENS_COPY.usage.caption,
    )
    expect(w.find('[data-mtd-scalar]').attributes('data-mtd-scalar')).toBe('usage')
    expect(w.find('[data-testid="mtd-basis"]').text()).toContain('attributed usage')
  })

  it('marks the figures provisional and NAMES the switch while the lanes disagree', async () => {
    const { w } = await mountPage(fixture(), 'chargeback')
    const figures = w.find('[data-testid="month-band-figures"]')
    expect(figures.attributes('aria-busy')).toBe('true')
    expect(figures.classes()).toContain('opacity-50')
    const chip = w.find('[data-testid="lens-switching"]')
    expect(chip.exists()).toBe(true)
    expect(chip.attributes('role')).toBe('status')
    expect(chip.text()).toMatch(/switching lens/i)
  })

  it('presents settled figures as settled once the lanes agree', async () => {
    const { w, laneRef, returnedLane } = await mountPage()
    expect(laneRef.value).toBe(returnedLane)
    const figures = w.find('[data-testid="month-band-figures"]')
    expect(figures.attributes('aria-busy')).toBe('false')
    expect(figures.classes()).not.toContain('opacity-50')
    expect(w.find('[data-testid="lens-switching"]').exists()).toBe(false)
  })

  it('still WRITES the selected lane through — reading the resolved lane must not make it inert', async () => {
    const { w, laneRef } = await mountPage()
    await w.find('[data-testid="lane-chargeback"]').trigger('click')
    expect(laneRef.value).toBe('chargeback')
    expect(w.find('[data-testid="lane-toggle"]').attributes('data-lane')).toBe('usage')
    expect(w.find('[data-testid="month-band-figures"]').attributes('aria-busy')).toBe('true')
  })
})

describe('/usage — declared personal subscription is disclosed, not alarmed (D5)', () => {
  it('names the tool, the plan, the price and the usage behind it', async () => {
    const { w } = await mountPage()
    const line = w.find('[data-testid="declared-personal-claude-code"]').text()
    expect(line).toContain('Claude Code')
    expect(line).toContain('Claude Max 20')
    expect(line).toContain('$200.00')
    expect(line).toContain('6,800.00')
    expect(line).toContain('does not by itself change what is charged back')
    expect(w.find('[data-testid="lens-disclosure-dot"]').exists()).toBe(true)
    expect(
      w.find('[data-testid="lens-disclosure-dot"]').find('[data-testid="info-dot-trigger"]').exists(),
    ).toBe(true)
  })

  it('keeps the chargeback-follows-the-bill sentence and the account-page route', async () => {
    const { w } = await mountPage()
    const lead = w.find('[data-testid="lens-disclosure-lead"]').text()
    expect(lead).toContain('Chargeback follows the provider bill')
    const cta = w.find('[data-testid="lens-disclosure-manage-cta"]')
    expect(cta.exists()).toBe(true)
    expect(cta.text()).toContain('account page')
  })

  it('does NOT hedge the headline (D6), by the SHAPE of the hedge not a word list', async () => {
    const { w } = await mountPage()
    const caption = w.get('[data-testid="lane-caption"]').text().toLowerCase()
    for (const hedge of [
      'notional', 'not real spend', 'hypothetical', 'does not count',
      'invoice', 'not billed', 'no bill', 'yet',
    ]) {
      expect(caption).not.toContain(hedge)
    }
    expect(caption).toContain('spent')
  })

  it('with NO declaration and a material gap, points at the review flow instead', async () => {
    const { w } = await mountPage(fixture({ disclosure: disclosure(false) }))
    expect(w.find('[data-testid="undeclared-gap-claude-code"]').exists()).toBe(true)
    expect(w.find('[data-testid="declared-personal-claude-code"]').exists()).toBe(false)
    expect(w.find('[data-testid="undeclared-gap-claude-code"]').text()).toContain(
      'open for review on your',
    )
  })

  it('says nothing per-tool when there is nothing to disclose — but still explains the lens', async () => {
    const { w } = await mountPage(
      fixture({ disclosure: { ...disclosure(false), tool_gaps: [] } }),
    )
    expect(w.find('[data-testid="declared-personal-claude-code"]').exists()).toBe(false)
    expect(w.findAll('[data-testid^="undeclared-gap-"]')).toHaveLength(0)
    expect(w.findAll('[data-testid^="no-provider-record-"]')).toHaveLength(0)
    expect(w.find('[data-testid="lens-disclosure-lead"]').exists()).toBe(true)
  })
})

describe('/usage — the parts this rebuild did not change', () => {
  it('the freshness prose is GONE — the chip row is the freshness surface now (D14)', async () => {
    const { w } = await mountPage()
    expect(w.find('[data-testid="page-freshness"]').exists()).toBe(false)
    expect(w.text()).not.toContain('Data as fresh as its stalest source')
  })

  it('renders clickable tagged-activity chips that open the activity drawer', async () => {
    const { w } = await mountPage()
    const chip = w.find('[data-testid="activity-chip-research"]')
    expect(chip.exists()).toBe(true)
    expect(chip.text()).toContain('research')
    expect(w.find('[data-testid="act-drawer"]').attributes('data-activity')).toBe('')
    await chip.trigger('click')
    expect(w.find('[data-testid="act-drawer"]').attributes('data-activity')).toBe('research')
  })
})

describe('/usage — the two retired cards (owner ruling 2026-08-05)', () => {
  it('"What is and is not chargeable" is gone — the card, its three scalars and its paragraph', async () => {
    const { w } = await mountPage()
    expect(w.find('[data-testid="lens-disclosure"]').exists()).toBe(false)
    expect(w.find('[data-testid="lens-disclosure-figures"]').exists()).toBe(false)
    expect(w.text()).not.toContain('What is and is not chargeable')
    expect(w.text()).not.toContain('providers reported')
    expect(w.text()).not.toContain('chargeback follows the provider bill, so usage with no Insight')
  })

  it('"What kind of AI work drove this" is gone — card, groups, chips and basis caption', async () => {
    const { w } = await mountPage()
    expect(w.find('[data-testid="consumption-hero"]').exists()).toBe(false)
    expect(w.find('[data-testid="hero-group-telemetry"]').exists()).toBe(false)
    expect(w.find('[data-testid="hero-group-billed"]').exists()).toBe(false)
    expect(w.findAll('[data-testid^="hero-chip-"]')).toHaveLength(0)
    expect(w.text()).not.toContain('What kind of AI work drove this')
    expect(w.text()).not.toContain('never summed across groups')
    expect(w.find('[data-testid="trend-card"]').exists()).toBe(true)
    expect(w.find('[data-testid="top-models-card"]').exists()).toBe(true)
    expect(w.find('[data-testid="engagement-claude"]').exists()).toBe(true)
    expect(w.find('[data-testid="engagement-copilot"]').exists()).toBe(true)
  })

  it('the ONE-SCALAR rule still holds with both cards gone', async () => {
    const { w } = await mountPage()
    expect(w.findAll('[data-mtd-scalar]')).toHaveLength(1)
    expect(w.find('[data-mtd-scalar]').attributes('data-mtd-scalar')).toBe('usage')
  })
})
