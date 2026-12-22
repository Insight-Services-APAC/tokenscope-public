// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { defineComponent, isRef, ref, type Ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import HomePage from '../../../app/pages/index.vue'
import LensDisclosure from '../../../app/components/me/LensDisclosure.vue'
import UiFreshness from '../../../app/components/ui/Freshness.vue'
import { stubServerClock } from '../../helpers/server-clock'

vi.mock('../../../app/composables/useActivityFirstPage', () => ({ useActivityFirstPage: () => ({}) }))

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

const STUBS = {
  UiPageHead: {
    props: ['title', 'sub', 'eyebrow', 'crumbs'],
    template:
      '<div data-stub="page-head"><h1>{{ title }}</h1><p>{{ sub }}</p><slot name="actions" /></div>',
  },
  UiCard: passThrough('card'),
  UiEyebrow: passThrough('eyebrow'),
  UiBadge: {
    props: ['kind', 'dot'],
    template: '<span data-stub="badge" :data-kind="kind"><slot /></span>',
  },
  UiButton: passThrough('button'),
  UiEmptyState: true,
  UiFetchErrorBanner: true,
  UiFreshness,
  UiPbar: { props: ['pct', 'guide'], template: '<div data-testid="pbar" :data-pct="pct" :data-guide="String(!!guide)" />' },
  UiToolPill: true,
  NuxtLink: passThrough('link'),
  Icon: true,
  UsageModelBadge: true,
  HomeRecentSpendStrip: true,
  HomeNeedsTaggingPanel: true,
  HomeOtherSurfacesPanel: true,
  HomeTagSessionDialog: true,
  SessionDetailDrawer: true,
  ActivityDetailDrawer: true,
  ProviderDayDetailDrawer: true,
  ActivityCard: { template: '<div data-testid="activity-card-stub" />' },
  HomeToolStatusStrip: { template: '<div data-testid="tool-status-stub" />' },
  ConnectClientDialog: true,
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

async function mountPage(patch: (f: Deep) => void = () => {}, reads: Record<string, unknown> = {}) {
  for (const [k, v] of Object.entries(FORMAT_MOCKS)) vi.stubGlobal(k, v)
  vi.stubGlobal('useSession', () => ({
    session: ref({ teammateId: 't1', displayName: 'Priya Nair' }),
    ensure: async () => {},
  }))
  vi.stubGlobal('usePersonalLens', () => ref('usage'))
  vi.stubGlobal('useRefreshOnVisible', () => {})
  stubServerClock('2026-11-11T10:00:00Z')
  const fixture = baseFixture() as unknown as Deep
  vi.stubGlobal('useLazyFetch', () => ({ data: ref(null), error: ref({ statusCode: 404 }), status: ref('error'), refresh: async () => {} }))
  patch(fixture)
  sentQuery = undefined
  vi.stubGlobal('useFetch', (url: string, opts?: { query?: unknown; default?: () => unknown }) => {
    const isHome = url === '/api/v1/me/home' || url.startsWith('/api/v1/me/home?')
    if (isHome) sentQuery = opts?.query
    return {
      data: isHome ? ref(fixture) : isRef(reads[url]) ? reads[url] : ref(url in reads ? reads[url] : (opts?.default?.() ?? {})),
      refresh: vi.fn(),
      pending: ref(false),
      error: ref(null),
    }
  })
  const Parent = defineComponent({
    components: { HomePage },
    template: '<Suspense><HomePage /></Suspense>',
  })
  const w = mount(Parent, { global: { stubs: STUBS, mocks: FORMAT_MOCKS } })
  await flushPromises()
  return w
}

function widthOf(style: string | undefined): number {
  const m = /width:\s*([\d.]+)%/.exec(style ?? '')
  return m ? Number(m[1]) : Number.NaN
}

afterEach(() => vi.unstubAllGlobals())

describe('dashboard — the band header', () => {
  it('carries the month, the month TOTAL and the day of the month', async () => {
    const w = await mountPage()
    expect(w.find('[data-testid="month-band"]').text()).toContain('July 2026')
    expect(w.find('[data-testid="month-band-total"]').text()).toBe('$967.15')
    expect(w.find('[data-testid="month-band-basis"]').text()).toBe(
      'attributed usage · month to date · day 14 of 31',
    )
  })

  it('the total IS project spend plus unallocated — the identity, not a third number', async () => {
    const f = baseFixture()
    const expected = Number(f.total_cost_usd) + Number(f.unallocated.total_cost_usd)
    expect(expected).toBeCloseTo(967.15, 2)
    const w = await mountPage()
    expect(w.find('[data-testid="month-band-total"]').text()).toBe('$967.15')
  })

  it('moves with the parts — more unallocated moves the band', async () => {
    const w = await mountPage((f) => {
      const u = f.unallocated as Deep
      u.total_cost_usd = '244.95'
      u.untagged_cost_usd = '138.07'
    })
    expect(w.find('[data-testid="month-band-total"]').text()).toBe('$1,067.15')
  })
})

describe('dashboard — the budgeted card', () => {
  it('the figure is the spend that HAS a budget, over the allocations', async () => {
    const w = await mountPage()
    const figure = w.find('[data-testid="hero-primary-figure"]')
    expect(figure.text()).toContain('$822.20')
    expect(figure.text()).toContain('$3,000.00')
    expect(figure.attributes('data-mtd-scalar')).toBe('usage')
    expect(w.text()).toContain('Budgeted · 4 budgets')
  })

  it('names spend on projects with no budget separately, and it foots', async () => {
    const w = await mountPage((f) => {
      ;(f.buckets as unknown[]).push(bucket('skunkworks', 'Skunkworks', '23.10', '0.00'))
      f.total_cost_usd = '845.30'
    })
    expect(w.find('[data-testid="hero-primary-figure"]').text()).toContain('$822.20')
    expect(w.find('[data-testid="hero-no-budget-spend"]').text()).toBe(
      'plus $23.10 on projects with no budget set for you',
    )
    expect(822.2 + 23.1).toBeCloseTo(845.3, 2)
    expect(w.find('[data-testid="month-band-total"]').text()).toBe('$990.25')
    expect(w.text()).toContain('Budgeted · 4 budgets')
  })

  it('with NO budget anywhere, the figure is project spend — not a forced $0.00', async () => {
    const w = await mountPage((f) => {
      f.buckets = [
        bucket('mga', 'Migration Assist', '23.41', '0.00'),
      ] as unknown as typeof f.buckets
      f.total_cost_usd = '23.41'
      f.total_allocation_usd = '0.00'
    })
    expect(w.text()).toContain('On projects · 0 budgets')
    expect(w.text()).not.toContain('Budgeted · 0 budgets')
    const figure = w.find('[data-testid="hero-primary-figure"]')
    expect(figure.text()).toContain('$23.41')
    expect(figure.text()).toContain('no budget allocated')
    expect(w.find('[data-testid="hero-no-budget-spend"]').exists()).toBe(false)
  })

  it('says nothing about no-budget spend when there is none', async () => {
    const w = await mountPage()
    expect(w.find('[data-testid="hero-no-budget-spend"]').exists()).toBe(false)
  })

  it('the share sub-line is percent-of-allocated and the day, in that order', async () => {
    const w = await mountPage()
    expect(w.find('[data-testid="hero-budgeted-share"]').text()).toBe(
      '27% of allocated · day 14 of 31',
    )
  })

  it('an even share is named as one, with no pace verdict; an amount a manager set keeps its verdict', async () => {
    const w = await mountPage((f) => {
      f.buckets = [
        bucket('even', 'Shared one', '900.00', '300.00', { budget_share: 'even' }),
        bucket('set', 'Split one', '900.00', '300.00', { budget_share: 'set' }),
        bucket('left-out', 'Left out', '5.00', '0.00', { budget_share: 'unset' }),
        bucket('zero', 'Set to nothing', '5.00', '0.00', { budget_share: 'set' }),
      ] as unknown as typeof f.buckets
      ;(f as Deep).quota_is_guide = true
    })
    const list = w.find('[data-testid="project-bucket-list"]').text()
    expect(list).toContain('/ $300.00 even share')
    expect(list).toContain('no share set for you')
    expect(list).toContain('/ $0.00')
    expect(list).not.toContain('no budget')
    expect(w.find('[data-testid="pace-even"]').exists()).toBe(false)
    expect(w.find('[data-testid="pace-projection-even"]').exists()).toBe(false)
    expect(w.find('[data-testid="pace-set"]').exists()).toBe(true)
    expect(w.find('[data-testid="hero-budgeted-share"]').text()).toContain('of your share')
    expect(w.findAll('[data-testid="pbar"]').map((b) => b.attributes('data-guide')), 'the headline, then the even and the set row').toEqual(['true', 'true', 'false'])
    expect(w.find('[data-testid="hero-primary-figure"]').text(), 'a $0 share is a share').toContain('$1,805.00')
    expect(w.find('[data-testid="hero-no-budget-spend"]').text()).toContain('$5.00')
  })

  it('a person whose only share was set to $0 reads their spend against it, not "no budget allocated"', async () => {
    const w = await mountPage((f) => {
      f.buckets = [bucket('zero', 'Set to nothing', '5.00', '0.00', { budget_share: 'set' })] as unknown as typeof f.buckets
      ;(f as Deep).total_allocation_usd = '0.00'
    })
    expect(w.find('[data-testid="hero-primary-figure"]').text().replace(/\s+/g, ' ')).toBe('$5.00 / $0.00')
    expect(w.text()).not.toContain('no budget allocated')
    expect(w.find('[data-testid="hero-no-budget-spend"]').exists()).toBe(false)
  })

  it('projects the month end from the figure above it', async () => {
    const w = await mountPage()
    expect(w.find('[data-testid="hero-projection"]').text()).toBe('≈$1,820.59 by month end')
  })

  it('withholds the projection before day 3', async () => {
    const w = await mountPage((f) => {
      ;(f.headline as Deep).run_rate = runRate('126.61', 1)
    })
    expect(w.find('[data-testid="hero-projection"]').text()).toBe('too early to project')
  })

  it('drops the aggregate token count', async () => {
    const w = await mountPage()
    const hero = w.find('[data-testid="hero-figures"]')
    expect(hero.text()).not.toContain('564240000')
    expect(hero.text().toLowerCase()).not.toContain('tokens')
  })

  it('has no status pill — the projection is the health signal', async () => {
    const w = await mountPage()
    expect(w.find('[data-testid="hero-status"]').exists()).toBe(false)
  })
})

describe('dashboard — the unallocated card', () => {
  it('draws tagged and untagged as SEPARATE segments against one scale', async () => {
    const w = await mountPage()
    const tagged = widthOf(w.find('[data-testid="unallocated-bar-tagged"]').attributes('style'))
    const untagged = widthOf(w.find('[data-testid="unallocated-bar-untagged"]').attributes('style'))
    expect(tagged).toBeCloseTo((106.88 / 144.95) * 100, 1)
    expect(untagged).toBeCloseTo((38.07 / 144.95) * 100, 1)
  })

  it('is NEVER solid amber when every unallocated dollar is decided', async () => {
    const w = await mountPage((f) => {
      const u = f.unallocated as Deep
      u.tagged_cost_usd = '144.95'
      u.untagged_cost_usd = '0.00'
      u.needs_tagging_count = 0
    })
    expect(widthOf(w.find('[data-testid="unallocated-bar-untagged"]').attributes('style'))).toBe(0)
    expect(
      widthOf(w.find('[data-testid="unallocated-bar-tagged"]').attributes('style')),
    ).toBeCloseTo(100, 1)
    expect(w.find('[data-testid="hero-unallocated-state"]').text()).toBe(
      'Above the cap · $0.00 undecided',
    )
  })

  it('marks the soft cap only when the total is past it', async () => {
    const over = await mountPage()
    const tick = over.find('[data-testid="unallocated-soft-cap-tick"]')
    expect(tick.exists()).toBe(true)
    expect(tick.attributes('style')).toContain('left: 68.9')

    const under = await mountPage((f) => {
      const u = f.unallocated as Deep
      u.total_cost_usd = '45.00'
      u.tagged_cost_usd = '30.00'
      u.untagged_cost_usd = '15.00'
      u.over_soft_cap = false
    })
    expect(under.find('[data-testid="unallocated-soft-cap-tick"]').exists()).toBe(false)
  })

  it('names the split, then says where the total stands against the cap', async () => {
    const over = await mountPage()
    expect(over.text()).toContain('tagged $106.88')
    expect(over.text()).toContain('untagged $38.07')
    expect(over.find('[data-testid="hero-unallocated-state"]').text()).toBe(
      'Above the cap · $38.07 undecided',
    )

    const within = await mountPage((f) => {
      const u = f.unallocated as Deep
      u.total_cost_usd = '45.00'
      u.tagged_cost_usd = '30.00'
      u.untagged_cost_usd = '15.00'
      u.over_soft_cap = false
    })
    expect(within.find('[data-testid="hero-unallocated-state"]').text()).toBe(
      'Within your allowance',
    )

    const none = await mountPage((f) => {
      const u = f.unallocated as Deep
      u.total_cost_usd = '0.00'
      u.tagged_cost_usd = '0.00'
      u.untagged_cost_usd = '0.00'
      u.needs_tagging_count = 0
      u.over_soft_cap = false
    })
    expect(none.find('[data-testid="hero-unallocated-state"]').text()).toBe(
      'Nothing outside a budget this month',
    )
  })

  it('a ZERO soft cap is not an allowance you are inside, nor a cap you are above', async () => {
    const w = await mountPage((f) => {
      const u = f.unallocated as Deep
      u.total_cost_usd = '10.00'
      u.untagged_cost_usd = '10.00'
      u.tagged_cost_usd = '0.00'
      u.soft_cap_usd = '0.00'
      u.over_soft_cap = false
    })
    const state = w.find('[data-testid="hero-unallocated-state"]').text()
    expect(state).toBe('No allowance configured')
    expect(state).not.toContain('Above the cap')
    expect(state).not.toContain('Within your allowance')
  })

  it('still names the dismissed and no-session parts, so the four foot to the total', async () => {
    const w = await mountPage((f) => {
      const u = f.unallocated as Deep
      u.total_cost_usd = '154.77'
      u.dismissed_cost_usd = '0.52'
      u.dismissed_count = 1
      u.untaggable_cost_usd = '9.30'
      u.untaggable_count = 2
    })
    expect(w.find('[data-testid="hero-dismissed"]').text()).toContain('0.52')
    const chip = w.find('[data-testid="hero-untaggable"]')
    expect(chip.text()).toContain('no session')
    expect(chip.text()).toContain('9.30')
    expect(chip.text().toLowerCase()).not.toContain('taggable')
    expect(chip.attributes('title')).toContain('base allowance')
    expect(106.88 + 38.07 + 0.52 + 9.3).toBeCloseTo(154.77, 2)
  })
})

describe('dashboard — one lens, and no lens control', () => {
  it('never asks the endpoint for a lane', async () => {
    await mountPage()
    expect(sentQuery).toBeUndefined()
  })

  it('renders no lens toggle and exactly one money scalar in the card', async () => {
    const w = await mountPage()
    expect(w.find('[data-testid="lane-toggle"]').exists()).toBe(false)
    expect(w.find('[data-testid="lens-switching"]').exists()).toBe(false)
    expect(w.find('[data-testid="hero-chargeback"]').exists()).toBe(false)
    const scalars = w.findAll('[data-mtd-scalar]')
    expect(scalars).toHaveLength(1)
    expect(scalars[0]!.attributes('data-mtd-scalar')).toBe('usage')
  })

  it('the lists under the hero still name their lens', async () => {
    const w = await mountPage()
    expect(w.text()).toContain('Attributed usage against your share of each budget')
    expect(w.text()).toContain('Attributed usage categorised with an activity')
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

describe('dashboard — the per-project pill', () => {
  it('reads the pace, not the raw percent', async () => {
    const w = await mountPage()
    expect(w.find('[data-testid="pace-apac-internal-projects"]').text()).toBe('Healthy')
    expect(w.find('[data-testid="pace-apac-q2-presales"]').text()).toBe('Not started')
    expect(w.find('[data-testid="pace-apac-q2-presales"]').attributes('data-kind')).toBe('neutral')
    expect(w.find('[data-testid^="pace-projection-"]').exists()).toBe(false)
  })

  it('does NOT project on day 1 — the pill takes the hero\'s day floor', async () => {
    const w = await mountPage((f) => {
      f.buckets = [bucket('tokenscope-public', 'TokenScope Support', '126.61', '1000.00')]
      f.total_cost_usd = '126.61'
      f.total_allocation_usd = '1000.00'
      ;(f.headline as Deep).run_rate = runRate('126.61', 1)
    })
    expect(w.find('[data-testid="pace-tokenscope-public"]').text()).toBe('Too early')
    expect(w.find('[data-testid="pace-tokenscope-public"]').attributes('data-kind')).toBe('neutral')
  })

  it("turns 'On pace to exceed' on a pace that will not last the month, once there are days behind it", async () => {
    const w = await mountPage((f) => {
      f.buckets = [bucket('tokenscope-public', 'TokenScope Support', '379.83', '1000.00')]
      f.total_cost_usd = '379.83'
      f.total_allocation_usd = '1000.00'
      ;(f.headline as Deep).run_rate = runRate('379.83', 3)
    })
    expect(w.find('[data-testid="pace-tokenscope-public"]').text()).toBe('On pace to exceed')
    expect(w.find('[data-testid="pace-tokenscope-public"]').attributes('data-kind')).toBe('rag-amber')
    expect(w.find('[data-testid="pace-projection-tokenscope-public"]').text()).toBe(
      'on pace for ~$3,924.91 by 31 July',
    )
  })

  it("prints the row's OWN landing under the pill, not the portfolio's", async () => {
    const w = await mountPage((f) => {
      f.buckets = [
        bucket('tokenscope-public', 'TokenScope Support', '379.83', '1000.00'),
        bucket('apac-internal-projects', 'APAC Internal Projects', '200.00', '1000.00'),
      ]
      f.total_cost_usd = '579.83'
      f.total_allocation_usd = '2000.00'
      ;(f.headline as Deep).run_rate = runRate('579.83', 3)
    })
    const a = w.find('[data-testid="pace-projection-tokenscope-public"]').text()
    const b = w.find('[data-testid="pace-projection-apac-internal-projects"]').text()
    expect(a).toBe('on pace for ~$3,924.91 by 31 July')
    expect(b).toBe('on pace for ~$2,066.67 by 31 July')
    for (const line of [a, b]) expect(line).not.toContain('$5,991.58')
  })

  it('leaves the no-budget row exactly as it was — text, not a pill', async () => {
    const w = await mountPage((f) => {
      ;(f.buckets as unknown[]).push(bucket('skunkworks', 'Skunkworks', '23.10', '0.00'))
      f.total_cost_usd = '845.30'
    })
    expect(w.find('[data-testid="pace-skunkworks"]').exists()).toBe(false)
    expect(w.find('[data-testid="usage-bucket-skunkworks"]').text()).toContain('no budget set')
  })
})

describe('dashboard — the parts this change did not touch', () => {
  it('keeps the freshness line, without the ingestion caveat', async () => {
    const w = await mountPage()
    expect(w.text()).toContain('Updated 1 min ago')
    expect(w.text()).not.toContain('Anthropic actuals lag')
  })

  it('hides the freshness line for a person who never sent device usage (issue 892)', async () => {
    const w = await mountPage((f) => {
      f.has_ever_emitted = false
      f.freshness_minutes_ago = null
    })
    expect(w.find('[data-testid="freshness"]').exists()).toBe(false)
    expect(w.text()).not.toContain('freshness unknown')
  })

  it('keeps the freshness line when the emission signal is unanswered (issue 892)', async () => {
    const w = await mountPage((f) => {
      delete f.has_ever_emitted
    })
    expect(w.find('[data-testid="freshness"]').exists()).toBe(true)
  })

  it('keeps a stale line for a person who sent usage and then stopped (issue 892)', async () => {
    const w = await mountPage((f) => {
      f.freshness_minutes_ago = 32 * 60
    })
    expect(w.find('[data-testid="freshness"]').attributes('data-tier')).toBe('stale')
    expect(w.text()).toContain('Updated 32 h ago')
  })

  it('does not hedge the primary figure', async () => {
    const w = await mountPage()
    const text = w.text().toLowerCase()
    for (const hedge of ['notional', 'not real spend', 'hypothetical', 'does not count']) {
      expect(text).not.toContain(hedge)
    }
    expect(w.text()).toContain('token spend')
  })

  it('shows the tools status strip, the tagged card and the Activity table', async () => {
    const w = await mountPage()
    expect(w.find('[data-testid="tool-status-stub"]').exists()).toBe(true)
    expect(w.find('[data-testid="connect-claude"]').exists()).toBe(false)
    expect(w.find('[data-testid="activity-card-stub"]').exists()).toBe(true)
    expect(w.find('[data-testid="spill-card"]').exists()).toBe(true)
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

  it('a genuinely new teammate still gets the plain invitation', async () => {
    const w = await mountPage((f) => {
      f.has_ever_emitted = false
      f.total_cost_usd = '0.00'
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

describe('dashboard: the part that cannot be changed (issue 676)', () => {
  it('is named with its amount when the server sends it', async () => {
    const w = await mountPage((f) => {
      const u = f.unallocated as Deep
      u.frozen_cost_usd = '4.20'
      u.frozen_count = 1
    })
    const chip = w.find('[data-testid="hero-frozen"]')
    expect(chip.text()).toContain("can't be changed")
    expect(chip.text()).toContain('4.20')
    expect(chip.attributes('title')).toContain('budget that has ended')
  })

  it('is absent when the server sends nothing (the preview off, or none)', async () => {
    const w = await mountPage()
    expect(w.find('[data-testid="hero-frozen"]').exists()).toBe(false)
  })
})

describe('dashboard: a project the reader is only assigned to (issue 676)', () => {
  const withAssigned = (f: Deep) => {
    ;(f.buckets as unknown[]).push(
      bucket('q3-results', 'Q3 Results Briefing', '300.00', '0.00', { source: 'contributed', assigned_only: true }),
    )
    f.total_cost_usd = '1122.20'
    f.assigned_cost_usd = '300.00'
  }

  it('says "assigned" where the budget would be: no budget figure, no "no budget", no pill', async () => {
    const w = await mountPage(withAssigned)
    const row = w.find('[data-testid="usage-bucket-q3-results"]')
    expect(row.text()).toContain('$300.00')
    expect(w.find('[data-testid="bucket-assigned-q3-results"]').text()).toBe('assigned')
    expect(row.text()).not.toContain('no budget')
    expect(row.text()).not.toContain('/ $')
    expect(w.find('[data-testid="pace-q3-results"]').exists()).toBe(false)
    expect(row.find('[data-testid="contributed-badge"]').exists()).toBe(false)
  })

  it('is its own line under the budgeted figure, and the three parts foot to project spend', async () => {
    const w = await mountPage(withAssigned)
    expect(w.find('[data-testid="hero-primary-figure"]').text()).toContain('$822.20')
    expect(w.find('[data-testid="hero-no-budget-spend"]').exists()).toBe(false)
    expect(w.find('[data-testid="hero-assigned-spend"]').text()).toBe('plus $300.00 on assigned projects')
    expect(w.text()).toContain('Budgeted · 4 budgets')
    expect(w.find('[data-testid="month-band-total"]').text()).toBe('$1,267.15')
  })

  it('is absent when no bucket is one', async () => {
    const w = await mountPage()
    expect(w.find('[data-testid="hero-assigned-spend"]').exists()).toBe(false)
  })
})

describe("Home: last month's review, placed by the server's first view", () => {
  const RECAP_STUBS = {
    HomeRecapCard: { props: ['recap'], template: '<div data-testid="recap-card-stub" />' },
    HomeRecapLine: { emits: ['expand'], template: '<button data-testid="recap-line-stub" @click="$emit(`expand`)" />' },
  }
  const shown = (firstView: boolean) => ({
    show: true, month: '2026-10', previous_month: '2026-09', first_view: firstView, total_usd: '10.00',
    previous_total_usd: null, change_pct: null, thin: true, habits: [], tone: 'first', sentence: 'You spent $10 on AI tools.', experiments: [],
  })
  async function mountWithRecap(recap: Ref<unknown>) {
    const posts: Array<[string, unknown]> = []
    vi.stubGlobal('$fetch', vi.fn(async (url: string, opts?: { body?: unknown }) => { posts.push([url, opts?.body]); return {} }))
    Object.assign(STUBS, RECAP_STUBS)
    const w = await mountPage(() => {}, { '/api/v1/me/recap': recap })
    return { w, posts }
  }
  const before = (html: string, a: string, b: string) => html.indexOf(a) >= 0 && html.indexOf(a) < html.indexOf(b)

  it('a first visit shows the full review above the figures, records seen once, and stays open after a refresh', async () => {
    const recap = ref<unknown>(shown(true))
    const { w, posts } = await mountWithRecap(recap)
    expect(w.find('[data-testid="recap-line-stub"]').exists()).toBe(false)
    expect(before(w.html(), 'recap-card-stub', 'hero-summary')).toBe(true)
    expect(posts).toEqual([['/api/v1/me/recap/seen', { month: '2026-10' }]])
    recap.value = shown(false)
    await flushPromises()
    expect(w.find('[data-testid="recap-card-stub"]').exists()).toBe(true)
    expect(w.find('[data-testid="recap-line-stub"]').exists()).toBe(false)
    expect(posts).toHaveLength(1)
  })

  it('a later visit shows one line below the figures, and Show the review opens it there', async () => {
    const { w, posts } = await mountWithRecap(ref<unknown>(shown(false)))
    expect(w.find('[data-testid="recap-card-stub"]').exists()).toBe(false)
    expect(before(w.html(), 'hero-summary', 'recap-line-stub')).toBe(true)
    expect(posts).toEqual([])
    await w.get('[data-testid="recap-line-stub"]').trigger('click')
    expect(before(w.html(), 'hero-summary', 'recap-card-stub')).toBe(true)
  })
})
