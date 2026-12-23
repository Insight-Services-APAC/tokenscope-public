// @vitest-environment happy-dom
import { advisorySentence } from '../../../shared/usage/advisory-copy'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { defineComponent, ref, computed } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { stubServerClock } from '../../helpers/server-clock'
import ConsumptionPage from '../../../app/pages/usage/index.vue'

vi.mock('../../../app/composables/useActivityFirstPage', () => ({ useActivityFirstPage: () => ({}) }))

const runRate = (mtd: string) => ({
  projected_month_end_usd: (Number(mtd) * 2).toFixed(2),
  days_elapsed: 14,
  days_in_month: 31,
  method: 'linear-mtd',
  is_projection: true,
})

const heroWindow = {
  from: '2026-07-01',
  to: '2026-07-31',
  is_month: true,
  month: '2026-07',
  days_elapsed: 14,
  days_in_month: 31,
}

const heroTiles = [
  { key: 'attributed', value_usd: '374.31', delta_pct: 0.12, delta_empty_reason: null, spark: [1, 2, 3, 4, 5, 6, 7, 8] },
  {
    key: 'budgeted', value_usd: '320.91', budgeted_share_pct: 0.857, no_budget_usd: '54.01',
    untagged_usd: '22.10', delta_pct: 0.09, delta_empty_reason: null, spark: [1, 2, 3, 4, 5, 6, 7, 8],
  },
  { key: 'quota', quota_basis: 'window-month' },
  { key: 'active_days', count: 9, days_so_far: 14, delta_abs: 2, delta_empty_reason: null, spark: [1, 0, 1, 0, 1, 0, 1, 0] },
]

const fixture = (over: Record<string, unknown> = {}) => ({
  headline: {
    lane: 'usage',
    month: '2026-07',
    mtd_usd: '374.31',
    run_rate: runRate('374.31'),
    quota: {
      total_usd: '500.00',
      base_allowance_usd: '100.00',
      allocation_usd: '400.00',
      projection: { state: 'projected', date: '2026-07-18' },
    },
  },
  disclosure: {
    attributed_usage_usd: '374.31',
    provider_reported_usd: '210.00',
    chargeable_usd: '6.12',
    declared_personal: [],
    declared_personal_usage_usd: '0.00',
    tool_gaps: [],
  },
  month: {
    spend_usd: '374.31', tokens: 1_000_000, quota_usd: '500.00',
    base_allowance_usd: '100.00', allocation_usd: '400.00', run_rate: runRate('374.31'),
  },
  window_days: 30,
  series: [{ day: '2026-07-01', cost_usd: '10.00', tokens: 100 }],
  series_by_model: [],
  mix: {
    by_model: [{ model: 'claude-opus-5', tokens: 100, cost_usd: '148.10' }],
    by_token_type: [],
    buckets: [],
    tagged_spend: [{ activity: 'research', cost_usd: '12.00' }],
    unallocated: {
      total_cost_usd: '22.10', untagged_cost_usd: '22.10', needs_tagging_count: 3,
      needs_tagging_sessions: 2, needs_tagging_days: 1,
    },
  },
  fidelity: { window_cost_usd: '374.31', advisory_cost_usd: '96.40' },
  insights: [
    {
      id: 'cache-hit-starvation',
      severity: 'medium',
      group: 'context-management',
      headline: 'Cache hit ratio 14% on 2.1M prompt tokens.',
      evidence: {},
      related_levers: ['R2'],
      estimated_monthly_savings_usd: '18.00',
    },
  ],
  freshness_minutes_ago: 30,
  aggregate_refreshed_minutes_ago: 0,
  hero_tiles: { window: heroWindow, tiles: heroTiles },
  provider_truth: { month: '2026-07', mtd_usd: '210.00', run_rate: runRate('210.00') },
  page_freshness: {
    telemetry_minutes_ago: 30, aggregate_minutes_ago: 0,
    provider_feed_minutes_ago: 95, worst_minutes_ago: 95,
  },
  providerStates: [
    { vendor: 'anthropic', state: 'settling', settlesAt: '2026-08-30' },
    { vendor: 'usage', state: 'estimated' },
  ],
  coverage: { applicable: false, denominator: null, connected: 0, nonConnected: 0, stale: false },
  by_tool: {
    total_usd: '374.31',
    tools: [
      {
        tool: 'claude', usd: '309.54', active_days: 6,
      },
    ],
  },
  copilot_reported: true,
  where_it_went: {
    total_usd: '374.31',
    untagged_usd: '22.10',
    no_project: {
      worklist_usd: '3.00',
      activity_tagged_usd: '7.00',
      dismissed_usd: '5.00',
      untaggable_usd: '7.10',
    },
    rows: [
      {
        project_id: 'p1', code: 'ACME-1', display_name: 'Acme Platform',
        mine_usd: '228.40', project_total_usd: '3410.22', allocation_usd: '3000.00', is_member: true,
      },
      {
        project_id: 'p2', code: 'ENDED-1', display_name: 'Ended Engagement',
        mine_usd: '92.51', project_total_usd: '980.03', allocation_usd: null, is_member: false,
      },
    ],
  },
  ...over,
})

const claudeDetail = (over: Record<string, unknown> = {}) => ({
  tool: 'claude', usd: '309.54', active_days: 6, sessions: 38, median_usd: 2.1,
  models: [
    { key: 'claude-opus-5', label: 'Opus 5', usd: '261.14', gap_reason: null },
    { key: '__null_model:provider-day-grain', label: 'Copilot day-grain money', usd: '48.40', gap_reason: 'provider-day-grain' },
  ],
  days: [
    { day: '2026-07-14', usd: '100.00', partial: true, sessions: 2, projects: ['Acme Platform'] },
    { day: '2026-07-13', usd: '200.00', sessions: 1, projects: [] },
    { day: '2026-07-10', usd: '4.00' },
    { day: '2026-07-09', usd: '3.00', sessions: 1, projects: ['Acme Platform', 'Harbour'] },
    { day: '2026-07-08', usd: '2.50' },
    { day: '2026-07-07', usd: '0.04' },
  ],
  claude: {
    sessions: 38, active_days: 9, web_searches: 214,
    surfaces: [
      { tool: 'claude-code', usd: '300.00' },
      { tool: 'claude-ai', usd: '74.31' },
    ],
  },
  context_residency: {
    window: { from: '2026-07-01', to: '2026-07-31' },
    segments: [
      { band: '0-200k', costUsd: 246.6 },
      { band: '200k+', costUsd: 157.71 },
    ],
    remainder: { costUsd: 4, reason: 'before-collection', label: 'not banded — before collection began' },
    totalUsd: 408.31,
  },
  ...over,
})

const copilotDetail = (over: Record<string, unknown> = {}) => ({
  tool: 'github-copilot', usd: '0.00', active_days: 0, sessions: null, median_usd: null, models: [], days: [],
  copilot: {
    interactions: 214, locKept: 1900, locSuggested: 4600, locDeleted: null,
    locSuggestedToDelete: null, keptPct: 41.3, generationActivity: 88, acceptanceActivity: 70,
    languages: [
      { language: 'TypeScript', sharePct: 52 },
      { language: 'Python', sharePct: 31 },
      { language: 'Go', sharePct: 17 },
    ],
    models: [{ model: 'gpt-5', sharePct: 100 }],
    harnesses: [
      { harness: 'Copilot CLI', sharePct: 75 },
      { harness: 'Copilot App', sharePct: 25 },
    ],
    ideActivityExcluded: true,
    ...over,
  },
})

type Details = Record<string, unknown>
const toolReads: string[] = []
const toolWindows: Record<string, unknown>[] = []

const worklistFixture = {
  sessions: [
    {
      session_id: 'wl-sess-1', instance_id: 'i1', tool: 'claude-code', cost_usd: '9.12',
      tokens: 100, last_event: '2026-07-14T10:00:00.000Z', activity: null, by_model: [],
    },
  ],
  unaccounted: [
    { id: 'ua-1', day: '2026-07-12', tool: 'copilot-cli', cost_usd: '6.10', tokens: 0 },
  ],
  dismissed: { sessions: [], unaccounted: [] },
}

const passThrough = (tag: string) => ({ template: `<div data-stub="${tag}"><slot /><slot name="actions" /></div>` })

const RankedBarSpy = {
  props: ['rows', 'topN', 'valueFormat'],
  template: '<div data-testid="ranked-bar-stub">{{ rows.map((r) => r.label).join("|") }}</div>',
}

const NeedsTaggingSpy = {
  props: ['sessions', 'unaccounted', 'dismissed', 'summary', 'loadFailed'],
  template:
    '<div data-testid="needs-tagging-stub" :data-sessions="sessions.length" :data-unaccounted="unaccounted.length" :data-summary-count="summary.needs_tagging_count">' +
    '<button data-testid="stub-tag-day" @click="$emit(\'tag-day\', unaccounted[0])">tag day</button>' +
    '<button data-testid="stub-day-detail" @click="$emit(\'day-detail\', unaccounted[0])">day detail</button>' +
    '<button data-testid="stub-tag-session" @click="$emit(\'tag-session\', sessions[0])">tag session</button>' +
    '</div>',
}

const TagDialogSpy = {
  props: ['target', 'projects', 'activityTypes'],
  template: '<div data-testid="tag-dialog-stub" :data-subject="target ? (target.subject_label ?? target.session_id) : \'\'" />',
}

const DayDrawerSpy = {
  props: ['recordId'],
  template: '<div data-testid="day-drawer-stub" :data-record="recordId ?? \'\'" />',
}

const STUBS = {
  UiFetchErrorBanner: { props: ['error', 'label'], emits: ['retry'], template: '<div v-if="error" data-testid="fetch-error-banner">{{ label }}<button @click="$emit(\'retry\')" /></div>' },
  UiPageHead: passThrough('page-head'),
  UiCard: passThrough('card'),
  UiEyebrow: passThrough('eyebrow'),
  UiBadge: passThrough('badge'),
  UiButton: { template: '<button><slot /></button>' },
  UiEmptyState: true,
  NuxtLink: passThrough('link'),
  UsageWindowToggle: passThrough('window-toggle'),
  ChartsStackedBars: true,
  ChartsTrendArea: true,
  ChartRankedBar: RankedBarSpy,
  MeLensDisclosure: true,
  ReportingLaneToggle: {
    props: ['modelValue', 'captions'],
    template: '<div data-testid="lane-toggle" :data-lane="modelValue" />',
  },
  DateRangeControl: { template: '<div data-testid="date-range-stub" />' },
  CcHeaderNotes: {
    props: ['providerStates', 'coverage', 'lane'],
    template: '<div data-testid="chip-row-stub" :data-states="providerStates.length" :data-lane="lane" />',
  },
  SessionDetailDrawer: true,
  ActivityDetailDrawer: true,
  ActivityCard: { template: '<div data-testid="activity-card-stub" />' },
  NeedsTaggingPanel: NeedsTaggingSpy,
  HomeTagSessionDialog: TagDialogSpy,
  ProviderDayDetailDrawer: DayDrawerSpy,
  UiToolPill: true,
  UsageModelBadge: true,
  Icon: true,
  MyCampaigns: true,
}

const FORMAT_MOCKS = {
  fmtUsd: (n: number | string | null | undefined) =>
    n == null || n === '' || !Number.isFinite(Number(n))
      ? '—'
      : `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
  fmtTokens: (n: number) => String(n),
  fmtTimeAgo: () => 'just now',
  clientMeta: (tool: string) => ({ name: tool === 'claude-ai' ? 'Claude Chat' : 'Claude Code', icon: 'x' }),
}

interface Failing { usage?: () => void; ai?: () => void }
async function mountPage(data = fixture(), aiBody: Record<string, unknown> | null = null, open = true, details: Details = {}, hash = '', failing: Failing = {}) {
  toolReads.length = 0
  toolWindows.length = 0
  const detailOf: Details = { claude: claudeDetail(), 'github-copilot': copilotDetail(), ...details }
  for (const [k, v] of Object.entries(FORMAT_MOCKS)) vi.stubGlobal(k, v)
  vi.stubGlobal('useSession', () => ({
    session: ref({ teammateId: 't1', displayName: 'Priya' }),
    ensure: async () => {},
  }))
  vi.stubGlobal('usePersonalLens', () => ref<'usage' | 'chargeback'>('usage'))
  vi.stubGlobal('useRefreshOnVisible', () => {})
  vi.stubGlobal('useReportState', () => ({
    month: ref<string | null>(null),
    from: ref<string | null>(null),
    to: ref<string | null>(null),
  }))
  stubServerClock()
  vi.stubGlobal('useRoute', () => ({ params: {}, query: {}, hash }))
  vi.stubGlobal('useRouter', () => ({ replace: vi.fn() }))
  vi.stubGlobal('navigateTo', vi.fn())
  vi.stubGlobal('useNuxtData', () => ({ data: ref(null) }))
  vi.stubGlobal('useLazyFetch', (url: string, opts?: { query?: { value?: { tool?: string } } }) => {
    if (url === '/api/v1/me/usage/tool') {
      const tool = opts?.query?.value?.tool ?? ''
      toolReads.push(tool)
      toolWindows.push({ ...opts?.query?.value })
      return { data: ref(detailOf[tool] ?? null), error: ref(null), status: ref('success'), refresh: async () => {} }
    }
    if (failing.ai && url === '/api/v1/me/ai-budget') return { data: ref(null), error: ref({ statusCode: 500 }), status: ref('error'), refresh: async () => failing.ai!() }
    if ((aiBody || failing.ai) && url === '/api/v1/me/capabilities') return { data: ref({ features: ['ai-budget'] }), error: ref(null), status: ref('success'), refresh: async () => {} }
    if (aiBody && url === '/api/v1/me/ai-budget') return { data: ref(aiBody), error: ref(null), status: ref('success'), refresh: async () => {} }
    if (url === '/api/v1/me/quarantined-spend') return { data: ref({ sessions: [] }), execute: async () => {}, refresh: async () => {}, error: ref(null), status: ref('success') }
    if (url === '/api/v1/me/sessions/untagged') return { data: ref(worklistFixture), error: ref(null), status: ref('success'), refresh: async () => {} }
    return { data: ref(null), error: ref({ statusCode: 404 }), status: ref('error'), refresh: async () => {} }
  })
  vi.stubGlobal('useFetch', (url: string, opts?: { query?: { value?: Record<string, unknown> } }) => {
    void computed(() => opts?.query?.value ?? {}).value
    const body = url.startsWith('/api/v1/me/usage')
      ? data
      : url.startsWith('/api/v1/me/sessions/untagged')
        ? worklistFixture
        : url.startsWith('/api/v1/me/quarantined-spend')
          ? { sessions: [] }
          : url.startsWith('/api/v1/me/projects')
            ? { projects: [] }
            : { activity_types: [] }
    if (failing.usage && url.startsWith('/api/v1/me/usage')) return { data: ref(null), refresh: vi.fn(async () => failing.usage!()), execute: vi.fn(), pending: ref(false), error: ref({ statusCode: 500 }), status: ref('error') }
    return { data: ref(body), refresh: vi.fn(), execute: vi.fn(), pending: ref(false), error: ref(null), status: ref('success') }
  })
  const Parent = defineComponent({
    components: { ConsumptionPage },
    template: '<Suspense><ConsumptionPage /></Suspense>',
  })
  const w = mount(Parent, { global: { stubs: STUBS, mocks: FORMAT_MOCKS } })
  await flushPromises()
  if (open) await openAll(w)
  return w
}

async function openAll(w: ReturnType<typeof mount>) {
  for (const sel of ['[data-testid^="tool-toggle-"]', '[data-testid="advice-toggle"]', '[data-testid="undecided-toggle"]', '[data-testid="activity-open"]']) {
    for (const b of w.findAll(sel)) await b.trigger('click')
  }
  await flushPromises()
}

afterEach(() => vi.unstubAllGlobals())

describe('/usage: the sentence and what stays beside it', () => {
  it('says where most of it went, with the window, basis and day of the month', async () => {
    const w = await mountPage()
    const band = w.find('[data-testid="month-band"]')
    expect(band.text()).toContain('July 2026')
    expect(band.find('[data-testid="mtd-scalar"]').text()).toBe('$374.31')
    expect(band.find('[data-testid="usage-sentence"]').text()).toBe("Most of your $374.31 went on Acme Platform. $22.10 isn't on a project.")
    expect(band.text()).toContain('day 14 of 31')
    expect(w.find('[data-testid="scope-kpi-tile"]').exists()).toBe(false)
  })

  it('a custom range is named by its days, with no day of the month', async () => {
    const rangeWindow = { from: '2026-07-01', to: '2026-07-15', is_month: false, month: null, days_elapsed: null, days_in_month: null }
    const w = await mountPage(fixture({ hero_tiles: { window: rangeWindow, tiles: heroTiles } }))
    const band = w.find('[data-testid="month-band"]')
    expect(band.text()).toContain('2026-07-01 → 2026-07-15')
    expect(band.text()).not.toContain('day 14 of')
  })

  it('window presets are mounted (D16) beside the lane toggle', async () => {
    const w = await mountPage()
    expect(w.find('[data-testid="date-range-stub"]').exists()).toBe(true)
    expect(w.find('[data-testid="lane-toggle"]').exists()).toBe(true)
  })

  it('Daily spend keeps its 30/90 toggle and advisory footnote (D18)', async () => {
    const w = await mountPage()
    const card = w.find('[data-testid="trend-card"]')
    expect(card.find('[data-testid="window-30"]').attributes('aria-pressed')).toBe('true')
    expect(card.find('[data-testid="window-90"]').exists()).toBe(true)
    expect(card.text()).toContain('$96.40 of the last 30 days is indicative')
  })

  it('the settling chips mount from the payload operands (D14) and the prose is gone', async () => {
    const w = await mountPage()
    const chip = w.find('[data-testid="chip-row-stub"]')
    expect(chip.attributes('data-states')).toBe('2')
    expect(chip.attributes('data-lane')).toBe('usage')
    expect(w.text()).not.toContain('Data as fresh as its stalest source')
  })

  it('unpriced Codex usage reads "at least" with the reason beside the figure', async () => {
    const w = await mountPage(fixture({ codex: { tokens: 10, estimated_usd: null, pricing: 'rate-unavailable' } }))
    expect(w.find('[data-testid="mtd-scalar"]').text()).toBe('at least $374.31')
    expect(w.find('[data-testid="incomplete-note"]').text()).toContain('no price yet')
  })
})

describe('/usage: a tool row read out', () => {
  it('names the tool, days, amount and action apart, and points at the detail only while it exists', async () => {
    const w = await mountPage(fixture({ by_tool: { total_usd: '40.10', tools: [{ tool: 'claude', usd: '40.10', at_least_usd: '40.10', active_days: 12 }] } }), null, false)
    const toggle = w.get('[data-testid="tool-toggle-claude"]')
    expect(toggle.attributes('aria-label')).toBe('Claude, 12 days, some not priced, at least $40.10, show detail')
    expect(toggle.attributes('aria-controls')).toBeUndefined()
    await toggle.trigger('click')
    expect(toggle.attributes('aria-label')).toMatch(/, hide detail$/)
    expect(w.find(`#${toggle.attributes('aria-controls')}`).exists()).toBe(true)
  })

  it('a stall check that failed leaves the total "at least"', async () => {
    const w = await mountPage(fixture({ attribution_stall: { readFailed: true }, hero_tiles: { window: { ...heroWindow, spark_partial: true }, tiles: heroTiles } }))
    expect(w.get('[data-testid="mtd-scalar"]').text()).toBe('at least $374.31')
  })
})

describe('/usage: everything starts closed', () => {
  it('no tool row, advice, activity or undecided list is open, and none of their reads is on screen', async () => {
    const w = await mountPage(fixture(), null, false)
    const toggles = w.findAll('[data-testid^="tool-toggle-"]')
    expect(toggles.length).toBeGreaterThan(0)
    for (const t of toggles) expect(t.attributes('aria-expanded')).toBe('false')
    for (const gone of ['engagement-claude', 'insights-card', 'activity-card-stub', 'needs-tagging-stub']) {
      expect(w.find(`[data-testid="${gone}"]`).exists(), gone).toBe(false)
    }
    expect(toolReads).toEqual([])
  })

  it('a tool\'s models and sessions are read when its row opens, and only that tool\'s', async () => {
    const w = await mountPage(fixture(), null, false)
    await w.get('[data-testid="tool-toggle-github-copilot"]').trigger('click')
    expect(toolReads).toEqual(['github-copilot'])
  })

  it('a link to the to-do list opens it', async () => {
    const w = await mountPage(fixture(), null, false, {}, '#worklist')
    expect(w.find('[data-testid="needs-tagging-stub"]').exists()).toBe(true)
  })

  it('a link to the default project opens where usage counts', async () => {
    const w = await mountPage(fixture(), null, false, {}, '#default-project')
    expect(w.get('#default-project [data-testid="counts-toggle"]').attributes('aria-expanded')).toBe('true')
    expect((await mountPage(fixture(), null, false)).get('[data-testid="counts-toggle"]').attributes('aria-expanded')).toBe('false')
  })

  it('the advice line quotes the largest saving', async () => {
    const w = await mountPage(fixture(), null, false)
    expect(w.find('[data-testid="advice"]').text()).toContain('You could save about $18.00 a month.')
  })
})

describe('/usage rebuild — Top models (T16)', () => {
  it('each tool row lists its own models, a remainder keeping the reason it has', async () => {
    const w = await mountPage()
    const models = w.get('[data-testid="tool-row-claude"] [data-testid="tool-models"]')
    expect(models.findAll('li')).toHaveLength(2)
    expect(models.text()).toContain('Opus 5')
    expect(models.text()).toContain('$261.14')
    expect(models.text()).toContain('Copilot day-grain money')
    expect(models.text()).toContain("TokenScope has only the day's total for this money.")
  })

  it('each tool row lists its days newest first, today marked as not settled, and its sessions', async () => {
    const row = (await mountPage()).get('[data-testid="tool-row-claude"]')
    const days = () => row.findAll('[data-testid="tool-day-list"] li').map((l) => l.text().replace(/\s+/g, ' '))
    expect(days()).toEqual([
      '14 Jul (not settled) · 2 sessions · Acme Platform$100.00',
      '13 Jul · 1 session$200.00',
      '10 Jul$4.00',
      '9 Jul · 1 session · Acme Platform, Harbour$3.00',
      '2 earlier days$2.54',
    ])
    await row.get('[data-testid="tool-earlier-days"]').trigger('click')
    expect(days().slice(3)).toEqual(['9 Jul · 1 session · Acme Platform, Harbour$3.00', '8 Jul$2.50', '7 Jul$0.04'])
    expect(row.get('[data-testid="tool-sessions"]').text()).toBe('38 sessions. Half cost about $2.10 or less.')
    expect(row.get('[data-testid="tool-days"]').text()).toBe('6 days')
    expect(row.get('[data-testid="tool-amount"]').text()).toBe('$309.54')
  })

  it('the three donut mounts are GONE (D41)', async () => {
    const w = await mountPage()
    for (const gone of ['mix-models', 'mix-token-types', 'mix-destination']) {
      expect(w.find(`[data-testid="${gone}"]`).exists()).toBe(false)
    }
  })

  it('the insights card pairs beside it — self-visible, dismissible (kept)', async () => {
    const w = await mountPage()
    const card = w.find('[data-testid="insights-card"]')
    expect(card.exists()).toBe(true)
    expect(card.text()).toContain('Cache hit ratio 14%')
    expect(card.find('[data-testid="dismiss-cache-hit-starvation"]').exists()).toBe(true)
  })
})

describe('/usage rebuild — Where it went (T17)', () => {
  it('the against-budget cell shows the PROJECT state — over while the caller share is small', async () => {
    const w = await mountPage()
    const row = w.find('[data-testid="where-row-ACME-1"]')
    expect(row.text()).toContain('$228.40')
    const consumed = row.find('[data-testid="budget-state-consumed"]')
    expect(consumed.text()).toContain('114%')
    expect(consumed.classes()).toContain('text-rag-red')
    const pace = row.find('[data-testid="budget-state-pace-over"]')
    expect(pace.text()).toContain('252%')
    expect(pace.text()).toContain('~$7,551.20')
    expect(row.find('[data-testid="budget-state-pace"]').exists()).toBe(false)
  })

  it('a null allocation reads "no budget set"; the untagged row is n/a with the worklist pill', async () => {
    const w = await mountPage()
    expect(w.find('[data-testid="where-row-ENDED-1"]').text()).toContain('no budget set')
    const untagged = w.find('[data-testid="where-row-untagged"]')
    expect(untagged.text()).toContain('$22.10')
    expect(untagged.find('[aria-label="not applicable"]').exists()).toBe(true)
    expect(untagged.find('[data-testid="where-untagged-worklist-pill"]').element.tagName).toBe('BUTTON')
  })

  it('the worklist pill quotes the WORKLIST-ELIGIBLE figure, never the whole no-project remainder', async () => {
    const w = await mountPage()
    const pill = w.find('[data-testid="where-untagged-worklist-pill"]')
    expect(pill.exists()).toBe(true)
    expect(pill.text()).toContain('$3.00')
    expect(pill.text()).not.toContain('22.10')
    expect(w.find('[data-testid="where-row-untagged"]').text()).toContain('$22.10')
  })

  it('the other no-project states are drawn as their own segments, not folded away', async () => {
    const w = await mountPage()
    const row = w.find('[data-testid="where-row-untagged"]')
    for (const key of ['worklist', 'activity_tagged', 'dismissed', 'untaggable']) {
      const seg = row.find(`[data-testid="where-untagged-seg-${key}"]`)
      expect(seg.exists(), `segment ${key} must render`).toBe(true)
    }
    expect(row.find('[data-testid="where-untagged-seg-dismissed"]').attributes('title')).toContain(
      '$5.00',
    )
  })

  it('a zero-worklist window shows NO pill — an empty queue is not a call to action', async () => {
    const base = fixture()
    const w = await mountPage(
      fixture({
        where_it_went: {
          ...base.where_it_went,
          no_project: {
            worklist_usd: '0.00',
            activity_tagged_usd: '0.00',
            dismissed_usd: '0.00',
            untaggable_usd: '22.10',
          },
        },
      }),
    )
    expect(w.find('[data-testid="where-untagged-worklist-pill"]').exists()).toBe(false)
    expect(w.find('[data-testid="where-row-untagged"]').text()).toContain('$22.10')
  })

  it('rows foot to the window total including the untagged row', async () => {
    const w = await mountPage()
    const card = w.find('[data-testid="where-it-went"]')
    for (const usd of ['$228.40', '$92.51', '$22.10']) expect(card.text()).toContain(usd)
  })

  it('member rows LINK to the project; a non-member row is plain text (D29 rule)', async () => {
    const w = await mountPage()
    expect(w.find('[data-testid="where-link-ACME-1"]').exists()).toBe(true)
    expect(w.find('[data-testid="where-link-ENDED-1"]').exists()).toBe(false)
  })
})

describe('/usage Where it went: a row with unpriced Codex usage (issue 1188)', () => {
  const codexRows = () => {
    const base = fixture()
    return fixture({
      where_it_went: {
        ...base.where_it_went,
        rows: [
          ...base.where_it_went.rows,
          {
            project_id: 'p3', code: 'CODEX-ONLY', display_name: 'Codex Only',
            mine_usd: '0.00', project_total_usd: '0.00', allocation_usd: '500.00', is_member: true,
          },
          {
            project_id: 'p4', code: 'CODEX-PART', display_name: 'Codex Part',
            mine_usd: '40.00', project_total_usd: '100.00', allocation_usd: '1000.00', is_member: true,
          },
        ],
      },
    })
  }
  const aiBody = {
    month: '2026-07',
    today: '2026-07-14',
    tools: [],
    total_usd: '268.40',
    window: { from: '2026-07-01', to: '2026-07-31', is_month: true, month: '2026-07' },
    where_it_went: [
      { project_id: 'p1', code: 'ACME-1', display_name: 'Acme Platform', total_usd: '228.40', by_tool: [{ tool: 'claude', usd: '228.40' }] },
      { project_id: 'p3', code: 'CODEX-ONLY', display_name: 'Codex Only', total_usd: '0.00', by_tool: [{ tool: 'codex', usd: '0.00', unpriced: true }] },
      {
        project_id: 'p4', code: 'CODEX-PART', display_name: 'Codex Part', total_usd: '40.00',
        by_tool: [{ tool: 'claude', usd: '30.00' }, { tool: 'codex', usd: '10.00', unpriced: true }],
      },
    ],
  }

  it("a split read for another period is not put beside this period's amounts", async () => {
    const shown = async (from: string, to: string) => (await mountPage(codexRows(), { ...aiBody, window: { from, to } })).get('[data-testid="where-it-went"]').text()
    const same = await shown(heroWindow.from, heroWindow.to)
    expect(same).toBe((await mountPage(codexRows(), aiBody)).get('[data-testid="where-it-went"]').text())
    expect(await shown('2026-06-01', '2026-06-30')).not.toBe(same)
  })

  it('a row whose only usage is unpriced Codex reads Unknown, never $0.00, and claims no share of its budget', async () => {
    const w = await mountPage(codexRows(), aiBody)
    const row = w.find('[data-testid="where-row-CODEX-ONLY"]')
    expect(row.find('[data-testid="where-amount-CODEX-ONLY"]').text()).toBe('Unknown')
    expect(row.find('[data-testid="where-tools"]').text()).toContain('Unknown')
    const consumed = row.find('[data-testid="budget-state-consumed"]')
    expect(consumed.text()).toBe('Unknown share')
    expect(consumed.classes()).not.toContain('text-rag-green')
    expect(row.find('[data-testid="budget-state-pace"]').exists()).toBe(false)
    expect(row.find('[data-testid="budget-state-pace-over"]').exists()).toBe(false)
  })

  it('a row with some unpriced Codex reads "at least", and its under-budget share is not drawn as on track', async () => {
    const w = await mountPage(codexRows(), aiBody)
    const row = w.find('[data-testid="where-row-CODEX-PART"]')
    expect(row.find('[data-testid="where-amount-CODEX-PART"]').text()).toBe('at least $40.00')
    const consumed = row.find('[data-testid="budget-state-consumed"]')
    expect(consumed.text()).toBe('at least 10%')
    expect(consumed.classes()).toContain('text-carbon-3')
    expect(consumed.classes()).not.toContain('text-rag-green')
    expect(row.find('[data-testid="budget-state-pace"]').exists()).toBe(false)
  })

  it('a project total that leaves out another member\'s unpriced usage reads "at least" while my own amount stays firm', async () => {
    const data = codexRows()
    const mine = data.where_it_went.rows.find((r) => r.code === 'ACME-1')! as Record<string, unknown>
    Object.assign(mine, { project_total_usd: '50.00', allocation_usd: '200.00', project_total_lower_bound: true })
    const w = await mountPage(data, aiBody)
    const row = w.find('[data-testid="where-row-ACME-1"]')
    expect(row.find('[data-testid="where-amount-ACME-1"]').text()).toBe('$228.40')
    const consumed = row.find('[data-testid="budget-state-consumed"]')
    expect(consumed.text()).toBe('at least 25%')
    expect(consumed.classes()).not.toContain('text-rag-green')
    expect(row.find('[data-testid="budget-state-pace"]').exists()).toBe(false)
  })

  it('a row with every tool priced keeps its firm figure, colour and pace', async () => {
    const w = await mountPage(codexRows(), aiBody)
    const row = w.find('[data-testid="where-row-ACME-1"]')
    expect(row.find('[data-testid="where-amount-ACME-1"]').text()).toBe('$228.40')
    const consumed = row.find('[data-testid="budget-state-consumed"]')
    expect(consumed.text()).toBe('114%')
    expect(consumed.classes()).toContain('text-rag-red')
    expect(row.find('[data-testid="budget-state-pace-over"]').exists()).toBe(true)
  })
})

describe('/usage rebuild — engagement side-by-side (D22/T9)', () => {
  it('each provider speaks its OWN vocabulary — no fake symmetry', async () => {
    const w = await mountPage()
    const claude = w.find('[data-testid="engagement-claude"]')
    expect(claude.text()).toContain('38 sessions')
    expect(claude.text()).toContain('214 web searches')
    expect(claude.text().toLowerCase()).not.toContain('lines')

    const copilot = w.find('[data-testid="engagement-copilot"]')
    expect(copilot.text()).toContain('214 interactions')
    expect(copilot.text()).toContain('1.9k lines kept')
    expect(copilot.text()).toContain('4.6k suggested')
    expect(copilot.text().toLowerCase()).not.toContain('session')
    expect(copilot.find('[data-testid="engagement-copilot-deleted"]').exists()).toBe(false)
  })

  it('the harness bar splits CLI vs App, names its basis, and never says "session"', async () => {
    const w = await mountPage()
    const copilot = w.find('[data-testid="engagement-copilot"]')
    expect(copilot.find('[data-testid="engagement-copilot-harness-bar"]').exists()).toBe(true)
    const legend = copilot.find('[data-testid="engagement-copilot-harness-legend"]')
    expect(legend.text()).toContain('Copilot CLI 75%')
    expect(legend.text()).toContain('Copilot App 25%')
    expect(copilot.text()).toContain('by requests')
    expect(copilot.text().toLowerCase()).not.toContain('session')
  })

  it('the IDE note stands alone when there is no harness bar — the COMMON case', async () => {
    const w = await mountPage(
      fixture(), null, true,
      {
        'github-copilot': copilotDetail({
          interactions: null, locKept: null, locSuggested: null, keptPct: null, generationActivity: null,
          acceptanceActivity: null, languages: null, models: null, harnesses: null,
        }),
      },
    )
    const copilot = w.find('[data-testid="engagement-copilot"]')
    expect(copilot.find('[data-testid="engagement-copilot-harness-bar"]').exists()).toBe(false)
    expect(copilot.find('[data-testid="engagement-copilot-harness-ide-note"]').text()).toContain(
      'different measure',
    )
    expect(copilot.find('[data-testid="engagement-copilot-nodetail"]').exists()).toBe(false)
  })

  it('a single harness renders at 100% with no note when no IDE activity exists', async () => {
    const w = await mountPage(
      fixture(), null, true,
      {
        'github-copilot': copilotDetail({
          interactions: 5, locKept: null, locSuggested: null, keptPct: null, generationActivity: null,
          acceptanceActivity: null, languages: null, models: null,
          harnesses: [{ harness: 'Copilot App', sharePct: 100 }], ideActivityExcluded: false,
        }),
      },
    )
    const copilot = w.find('[data-testid="engagement-copilot"]')
    expect(copilot.find('[data-testid="engagement-copilot-harness-legend"]').text()).toContain(
      'Copilot App 100%',
    )
    expect(copilot.find('[data-testid="engagement-copilot-harness-ide-note"]').exists()).toBe(false)
  })

  it('a tool with no usage has no row, and no tool at all says so, never zeros', async () => {
    const w = await mountPage(fixture({ copilot_reported: false, by_tool: { total_usd: '0.00', tools: [] } }))
    expect(w.find('[data-testid="tool-row-claude"]').exists()).toBe(false)
    expect(w.find('[data-testid="tool-table-empty"]').text()).toBe('No tool usage in this window.')
  })
})

describe('/usage rebuild — residency + session economics (D19)', () => {
  it('residency renders bands + the reason-typed remainder footer', async () => {
    const w = await mountPage()
    const card = w.find('[data-testid="context-residency-card"]')
    expect(card.find('[data-testid="residency-band-0-200k"]').text()).toContain('$246.60')
    expect(card.find('[data-testid="residency-band-200k+"]').text()).toContain('$157.71')
    expect(card.find('[data-testid="residency-remainder"]').text()).toContain(
      'not banded — before collection began',
    )
    expect(card.text()).toContain('the premium band')
  })

  it('a window reaching below the floor shows the note and no bands or total', async () => {
    const note = 'Model and person detail is kept for 13 months. Totals by Business Unit go further back.'
    const w = await mountPage(
      fixture(), null, true,
      { claude: claudeDetail({ context_residency: { window: { from: '2025-01-01', to: '2025-01-31' }, segments: [], remainder: null, totalUsd: null, detailNote: note } }) },
    )
    const card = w.find('[data-testid="context-residency-card"]')
    expect(card.find('[data-testid="residency-empty"]').text()).toContain('kept for 13 months')
    expect(card.find('[data-testid="residency-band-0-200k"]').exists()).toBe(false)
  })

  it('web searches below the floor read not kept, never 0', async () => {
    const note = 'Model and person detail is kept for 13 months. Totals by Business Unit go further back.'
    const w = await mountPage(
      fixture(), null, true,
      { claude: claudeDetail({ claude: { sessions: 3, active_days: 2, web_searches: null, web_searches_note: note, surfaces: [] } }) },
    )
    const t = w.find('[data-testid="engagement-claude-lede"]').text()
    expect(t).toContain('web searches not kept')
    expect(t).not.toMatch(/\b0 web search/)
    expect(w.find('[data-testid="engagement-web-searches-note"]').text()).toContain('kept for 13 months')
  })

  it('the web-search note shows even when the range has no sessions', async () => {
    const note = 'Model and person detail is kept for 13 months. Totals by Business Unit go further back.'
    const w = await mountPage(
      fixture(), null, true,
      { claude: claudeDetail({ claude: { sessions: 0, active_days: 0, web_searches: null, web_searches_note: note, surfaces: [] } }) },
    )
    expect(w.find('[data-testid="engagement-web-searches-note"]').text()).toContain('kept for 13 months')
  })

  it('an opened tool is read for the window of the amounts shown, not the one in the picker', async () => {
    await mountPage(fixture({ hero_tiles: { window: { ...heroWindow, month: '2026-06' }, tiles: heroTiles } }))
    expect(toolWindows.length).toBeGreaterThan(0)
    for (const q of toolWindows) expect(q).toMatchObject({ month: '2026-06', from: undefined, to: undefined })
    await mountPage(fixture({ hero_tiles: { window: { ...heroWindow, is_month: false, month: null, from: '2026-06-02', to: '2026-06-09' }, tiles: heroTiles } }))
    for (const q of toolWindows) expect(q).toMatchObject({ month: undefined, from: '2026-06-02', to: '2026-06-09' })
  })

  it('a total that is a floor is the one rounded down', async () => {
    const tiles = [{ ...heroTiles[0]!, value_usd: '374.31', floor_usd: '374.30' }, ...heroTiles.slice(1)]
    const total = async (over: Record<string, unknown>) =>
      (await mountPage(fixture({ ...over, hero_tiles: { window: heroWindow, tiles } }))).get('[data-testid="mtd-scalar"]').text()
    expect(await total({})).toBe('$374.31')
    expect((await total({ codex: { pricing: { unpriced_records: 1 } }, by_tool: { total_usd: '374.31', tools: [{ tool: 'codex', usd: '374.31', at_least_usd: '374.30', active_days: 1 }] } })).toLowerCase()).toBe('at least $374.30')
  })

  it('sessions with no price give a count and no typical cost', async () => {
    const w = await mountPage(fixture(), null, true, { claude: claudeDetail({ at_least_usd: '309.54' }) })
    expect(w.get('[data-testid="tool-row-claude"] [data-testid="tool-sessions"]').text()).toBe('38 sessions.')
  })

  it('day-1 honesty: a few sessions give a count and no typical cost', async () => {
    const w = await mountPage(fixture(), null, true, { claude: claudeDetail({ sessions: 2, median_usd: 1 }) })
    expect(w.get('[data-testid="tool-row-claude"] [data-testid="tool-sessions"]').text()).toBe('2 sessions.')
  })
})

describe('/usage rebuild — worklist + sessions mounts (T18/T19)', () => {
  it('mounts the needs-tagging panel with the same operands Home feeds it', async () => {
    const w = await mountPage()
    const panel = w.find('[data-testid="needs-tagging-stub"]')
    expect(panel.exists()).toBe(true)
    expect(panel.attributes('data-sessions')).toBe('1')
    expect(panel.attributes('data-unaccounted')).toBe('1')
    expect(panel.attributes('data-summary-count')).toBe('3')
  })

  it('tag-day opens the SAME dialog with the day subject; day-detail opens the drawer', async () => {
    const w = await mountPage()
    await w.find('[data-testid="stub-tag-day"]').trigger('click')
    expect(w.find('[data-testid="tag-dialog-stub"]').attributes('data-subject')).toBe('2026-07-12')
    await w.find('[data-testid="stub-day-detail"]').trigger('click')
    expect(w.find('[data-testid="day-drawer-stub"]').attributes('data-record')).toBe('ua-1')
  })

  it('tag-session opens the dialog with the session subject', async () => {
    const w = await mountPage()
    await w.find('[data-testid="stub-tag-session"]').trigger('click')
    expect(w.find('[data-testid="tag-dialog-stub"]').attributes('data-subject')).toBe('wl-sess-1')
  })

  it('Activity opens when asked, and the worklist STAYS (§F4)', async () => {
    const w = await mountPage()
    expect(w.find('[data-testid="activity-card-stub"]').exists()).toBe(true)
    expect(w.find('[data-testid="needs-tagging-stub"]').exists()).toBe(true)
  })
})

describe('/usage rebuild — cache/aux retirement (T24, D23)', () => {
  it('the cache-card and aux-card are gone', async () => {
    const w = await mountPage()
    expect(w.find('[data-testid="cache-card"]').exists()).toBe(false)
    expect(w.find('[data-testid="aux-card"]').exists()).toBe(false)
    expect(w.text()).not.toContain('Cache economics')
    expect(w.text()).not.toContain('harness overhead')
  })

  it('NOT retired: the detectors’ card renders findings; the playbook route is intact', async () => {
    const w = await mountPage()
    expect(w.find('[data-testid="insights-card"]').exists()).toBe(true)
    expect(w.find('[data-testid="playbook-link"]').exists()).toBe(true)
  })

  it('the mix-destination nudge line died with its donut', async () => {
    const w = await mountPage()
    expect(w.text()).not.toContain('tag them on the dashboard')
  })
})

describe('worklist contract diff-guard (T18)', () => {
  const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')

  it('the contract components keep their endpoint strings and events', () => {
    const panel = read('app/components/home/NeedsTaggingPanel.vue')
    for (const s of ["'tagSession'", "'tagDay'", "'dayDetail'", "'tagBulk'", "'changed'"]) {
      expect(panel).toContain(s)
    }
    const drawer = read('app/components/provider-day/DetailDrawer.vue')
    expect(drawer).toContain('/api/v1/me/unaccounted/')
    const dialog = read('app/components/home/TagSessionDialog.vue')
    expect(dialog).toContain('/api/v1/me/worklist/bulk')
  })

  it('the worklist is wired once, for both pages', () => {
    const worklist = read('app/components/usage/Worklist.vue')
    for (const wiring of ['@tag-session=', '@tag-day=', '@tag-m365=', '@day-detail=', '@tag-bulk=', '@changed=']) {
      expect(worklist).toContain(wiring)
    }
    for (const src of [read('app/pages/index.vue'), read('app/pages/usage/index.vue')]) {
      expect(src).toContain('<TagDialogs')
      expect(src).not.toContain('/api/v1/me/sessions/recent')
      expect(src).not.toContain('RecentSessionsCard')
    }
  })

  it('the donut idiom and the retired cards are absent from the page source (D41)', () => {
    const usage = read('app/pages/usage/index.vue')
    expect(usage).not.toContain('ChartsDonutChart')
    expect(usage).not.toContain('cache-card')
    expect(usage).not.toContain('aux-card')
  })
})

describe('/usage speaks plainly (#600)', () => {
  it('the advisory sentence is the same words the drawer and project page use', () => {
    expect(advisorySentence('$1.00', 'the last 30 days')).toBe(
      "$1.00 of the last 30 days is indicative: worked out from the devices' own reports, and it may differ from what the provider records.",
    )
  })

  it('no admin coverage wording reaches this page', () => {
    const src = readFileSync('app/pages/usage/index.vue', 'utf8') + readFileSync('app/components/usage/Headline.vue', 'utf8')
    expect(src).not.toMatch(/census|denominator claimed/)
    expect(src).toContain('Copilot usage may be incomplete')
  })
})

describe('My usage: left over on an ended budget (issue 676)', () => {
  it('is its own segment, never worklist money', async () => {
    const base = fixture()
    const w = await mountPage(
      fixture({
        where_it_went: {
          ...base.where_it_went,
          no_project: { ...base.where_it_went.no_project, frozen_usd: '1.25' },
        },
      }),
    )
    const seg = w.find('[data-testid="where-untagged-seg-frozen"]')
    expect(seg.exists()).toBe(true)
    expect(seg.attributes('title')).toContain("can't be changed")
  })

  it('is not drawn when the server sends none', async () => {
    const w = await mountPage()
    expect(w.find('[data-testid="where-untagged-seg-frozen"]').exists()).toBe(false)
  })
})

describe('My usage: a project the reader is only assigned to (issue 676)', () => {
  const withAssigned = () => {
    const base = fixture()
    return fixture({
      where_it_went: {
        ...base.where_it_went,
        rows: [
          ...base.where_it_went.rows,
          { project_id: 'p9', code: 'Q3-RES', display_name: 'Q3 Results Briefing', mine_usd: '30.00', is_member: false, assigned: true },
        ],
      },
    })
  }

  it('reads "Q3 Results Briefing (assigned)" with their amount, and draws no against-budget cell', async () => {
    const w = await mountPage(withAssigned())
    const row = w.find('[data-testid="where-row-Q3-RES"]')
    expect(row.text()).toContain('Q3 Results Briefing (assigned)')
    expect(row.text()).toContain('$30.00')
    expect(row.find('[data-testid="budget-state-cell"]').exists()).toBe(false)
    expect(row.text()).not.toContain('no budget set')
    expect(row.text()).not.toContain('NaN')
    expect(w.find('[data-testid="where-link-Q3-RES"]').exists()).toBe(false)
  })

  it('a member row beside it keeps its cell, and no other row is marked', async () => {
    const w = await mountPage(withAssigned())
    expect(w.find('[data-testid="where-row-ACME-1"] [data-testid="budget-state-cell"]').exists()).toBe(true)
    expect(w.find('[data-testid="where-assigned-ACME-1"]').exists()).toBe(false)
    expect(w.find('[data-testid="where-assigned-ENDED-1"]').exists()).toBe(false)
  })

  it('says nothing about assignments when no row is one', async () => {
    const w = await mountPage()
    expect(w.find('[data-testid="where-it-went"]').text()).not.toContain('(assigned)')
  })
})

describe('My usage: the allowance states', () => {
  const askOf = (over: Record<string, unknown>) => ({ month: '2026-07', allowance_usd: '100.00', total_usd: '144.95', open_usd: '144.95', asked: false, tools: [], steps: [], ...over })
  const unallocated = (untagged: string, count: number) => ({
    ...fixture().mix,
    unallocated: { total_cost_usd: untagged, untagged_cost_usd: untagged, needs_tagging_count: count, needs_tagging_sessions: count, needs_tagging_days: 0 },
  })

  it('over with nothing to do: a quiet line under Not on a project', async () => {
    const w = await mountPage(fixture({ allowance_ask: askOf({}) }))
    const line = w.get('[data-testid="where-it-went"] [data-testid="over-allowance-quiet"]')
    expect(line.text()).toBe("Over the allowance. There's nothing you need to do.")
    expect(line.find('a, button').exists()).toBe(false)
    expect(w.find('[data-testid="allowance-ask"]').exists()).toBe(false)
    expect((await mountPage(fixture({ allowance_ask: askOf({ open_usd: '100.00' }) }))).find('[data-testid="over-allowance-quiet"]').exists()).toBe(false)
  })

  it('says nothing about this month\'s allowance while the page shows another month', async () => {
    const june = { ...heroWindow, from: '2026-06-01', to: '2026-06-30', month: '2026-06' }
    const w = await mountPage(fixture({ allowance_ask: askOf({}), hero_tiles: { window: june, tiles: heroTiles } }))
    expect(w.find('[data-testid="over-allowance-quiet"]').exists()).toBe(false)
  })

  it('a link to the to-do list opens it inside the ask when the person is asked', async () => {
    const asked = fixture({ allowance_ask: askOf({ asked: true, steps: ['tag-items'] }) })
    expect((await mountPage(asked, null, false)).find('[data-testid="needs-tagging-stub"]').exists()).toBe(false)
    expect((await mountPage(asked, null, false, {}, '#worklist')).find('[data-testid="allowance-ask"] [data-testid="needs-tagging-stub"]').exists()).toBe(true)
  })

  it('asked with nothing to tag: nothing on the page leads to the to-do list', async () => {
    const w = await mountPage(fixture({ allowance_ask: askOf({ asked: true, steps: ['default-project'] }) }))
    expect(w.find('[data-testid="undecided-toggle"]').exists()).toBe(false)
    expect(w.find('[data-testid="where-untagged-worklist-pill"]').exists()).toBe(false)
  })

  it('usage with no price makes every no-project amount a floor: undecided, the pill, the parts and the activities', async () => {
    const base = fixture()
    const over = (floor: Record<string, string>, whole: Record<string, string>) => fixture({
      mix: { ...base.mix, unallocated: { ...base.mix.unallocated, ...floor } },
      where_it_went: { ...base.where_it_went, ...whole },
    })
    const amounts = async (f: ReturnType<typeof fixture>) => {
      const w = await mountPage(f, null, false)
      return [
        w.get('[data-testid="undecided-toggle"]').text(),
        w.get('[data-testid="where-untagged-worklist-pill"]').text(),
        w.get('[data-testid="where-untagged-seg-dismissed"]').attributes('title'),
        w.get('[data-testid="activity-chip-research"]').text(),
      ]
    }
    for (const a of await amounts(over({ at_least_usd: '22.10' }, { untagged_at_least_usd: '22.10' }))) expect(a).toContain('at least $')
    for (const a of await amounts(base)) expect(a).not.toContain('at least')
  })

  it('the daily chart says when some of its days hold usage with no price', async () => {
    expect((await mountPage(fixture({ series_incomplete: true }))).get('[data-testid="series-incomplete"]').text()).toContain('no price yet')
    expect((await mountPage()).find('[data-testid="series-incomplete"]').exists()).toBe(false)
  })

  it('"Still undecided" shows only when something is', async () => {
    expect((await mountPage()).find('[data-testid="undecided-toggle"]').exists()).toBe(true)
    expect((await mountPage(fixture({ mix: unallocated('0.00', 0) }))).find('[data-testid="undecided-toggle"]').exists()).toBe(false)
  })

  it('a link to the to-do list opens it when only earlier months have something undecided', async () => {
    const w = await mountPage(fixture({ mix: unallocated('0.00', 0) }), null, false, {}, '#worklist')
    expect(w.find('[data-testid="needs-tagging-stub"]').exists()).toBe(true)
  })

  it.each([['0', 0], ['"0.00"', '0.00'], ['missing', undefined]])('with an allowance of %s, says nothing about one', async (_n, allowance) => {
    const w = await mountPage(fixture({ allowance_ask: askOf({ allowance_usd: allowance }) }))
    expect(w.get('[data-testid="where-row-untagged"]').text()).toContain('$')
    expect(w.find('[data-testid="over-allowance-quiet"]').exists()).toBe(false)
    expect(w.get('[data-testid="where-it-went"]').text().toLowerCase()).not.toContain('allowance')
  })
})

describe('My usage: every tool, with the AI budget preview on or off (issue 1282)', () => {
  const TOOLS = ['claude', 'github-copilot', 'm365-copilot', 'codex', 'other']
  const all = () => fixture({
    by_tool: { total_usd: '15.00', tools: TOOLS.map((tool, i) => ({ tool, usd: `${i + 1}.00`, active_days: i + 1 })) },
    month: { ...fixture().month, quota_used_usd: '120.00', quota_assigned_usd: '30.00', quota_is_guide: false },
  })
  const details = Object.fromEntries(TOOLS.map((tool) => [tool, { ...claudeDetail({ claude: undefined, context_residency: undefined }), tool }]))
  const preview = { month: '2026-07', today: '2026-07-14', tools: [{ tool: 'claude', spend_usd: '1.00' }], total_usd: '15.00', where_it_went: [], window: {} }

  it.each([['off', null], ['on', preview]] as const)('preview %s: each tool shows its amount closed and opens to its models and days', async (_n, ai) => {
    const w = await mountPage(all(), ai, false, details)
    for (const [i, tool] of TOOLS.entries()) {
      const row = w.get(`[data-testid="tool-row-${tool}"]`)
      expect(row.get('[data-testid="tool-amount"]').text(), tool).toBe(`$${i + 1}.00`)
      expect(row.find('[data-testid="tool-breakdown"]').exists()).toBe(false)
      await row.get('button').trigger('click')
      expect(row.get('[data-testid="tool-models"]').text(), tool).toContain('Opus 5')
      expect(row.find('[data-testid="tool-day-list"]').exists()).toBe(true)
      expect(row.find('[data-testid="tool-budget"]').exists()).toBe(ai !== null)
    }
  })

  it('the quota is one line for all tools, only with the preview, and never inside a tool', async () => {
    const on = await mountPage(all(), preview, true, details)
    expect(on.findAll('[data-testid="my-ai-quota"]')).toHaveLength(1)
    expect(on.get('[data-testid="tool-row-claude"]').text()).not.toContain('quota')
    expect((await mountPage(all(), null, true, details)).find('[data-testid="my-ai-quota"]').exists()).toBe(false)
  })
})

describe('My usage: figures that are late (issue 1282)', () => {
  const stall = { attribution_stall: { since: '2026-07-12' } }
  it('reads "at least" while the window reaches the day the figures stopped, and stays firm for one that ended before it', async () => {
    const now = await mountPage(fixture({ ...stall, hero_tiles: { window: { ...heroWindow, spark_partial: true }, tiles: heroTiles } }))
    expect(now.get('[data-testid="mtd-scalar"]').text()).toBe('at least $374.31')
    const window = { ...heroWindow, spark_partial: false }
    const reached = await mountPage(fixture({ ...stall, hero_tiles: { window, tiles: heroTiles } }))
    expect(reached.get('[data-testid="mtd-scalar"]').text()).toBe('at least $374.31')
    const past = await mountPage(fixture({ attribution_stall: { since: '2026-08-01T00:10:00.000Z' }, hero_tiles: { window, tiles: heroTiles } }))
    expect(past.get('[data-testid="mtd-scalar"]').text()).toBe('$374.31')
  })

  it('names the provider whose figures are late, in every window that reaches its last complete day, and not in an earlier one', async () => {
    const late = (since: string) => ({ late_feeds: [{ name: 'Claude', part: true, days: 3, since }, { name: 'GitHub Copilot', days: 1, since: '2026-08-03' }] })
    const now = await mountPage(fixture({ ...late('2026-07-12'), hero_tiles: { window: { ...heroWindow, spark_partial: true }, tiles: heroTiles } }))
    expect(now.get('[data-testid="late-feeds"]').text()).toBe("Some of Claude's figures are 3 days late. GitHub Copilot's figures are 1 day late. There's nothing for you to do.")
    expect(now.get('[data-testid="mtd-scalar"]').text()).toBe('at least $374.31')
    const reached = await mountPage(fixture({ ...late('2026-07-31'), hero_tiles: { window: { ...heroWindow, spark_partial: false }, tiles: heroTiles } }))
    expect(reached.get('[data-testid="late-feeds"]').text()).toBe("Some of Claude's figures are 3 days late. There's nothing for you to do.")
    expect(reached.get('[data-testid="mtd-scalar"]').text()).toBe('at least $374.31')
    const past = await mountPage(fixture({ ...late('2026-08-01'), hero_tiles: { window: { ...heroWindow, spark_partial: false }, tiles: heroTiles } }))
    expect(past.find('[data-testid="late-feeds"]').exists()).toBe(false)
    expect(past.get('[data-testid="mtd-scalar"]').text()).toBe('$374.31')
  })
})

describe('My usage: Copilot coverage that is not complete (issue 1282)', () => {
  const gap = { coverage: { applicable: true, denominator: 2, connected: 1, nonConnected: 1, stale: false } }
  it('someone with Copilot usage of their own reads "at least" and the badge, in a finished window too', async () => {
    const w = await mountPage(fixture({ ...gap, own_copilot_usage: true, hero_tiles: { window: { ...heroWindow, spark_partial: false }, tiles: heroTiles } }))
    expect(w.get('[data-testid="mtd-scalar"]').text()).toBe('at least $374.31')
    expect(w.find('[data-testid="me-copilot-coverage"]').exists()).toBe(true)
    expect(w.find('[data-testid="incomplete-note"]').exists()).toBe(false)
  })

  it('everyone else reads the amount, with no badge', async () => {
    const w = await mountPage(fixture({ ...gap, own_copilot_usage: false }))
    expect(w.get('[data-testid="mtd-scalar"]').text()).toBe('$374.31')
    expect(w.find('[data-testid="me-copilot-coverage"]').exists()).toBe(false)
  })
})

describe('My usage: usage with no price marks its own row (issue 1282)', () => {
  const where = (over: Record<string, unknown>, mine: Record<string, unknown> = {}) => {
    const w = fixture().where_it_went
    return { where_it_went: { ...w, ...over, rows: [{ ...w.rows[0], ...mine }, ...w.rows.slice(1)] } }
  }
  const amount = (w: Awaited<ReturnType<typeof mountPage>>, row: string) => w.get(`[data-testid="where-amount-${row}"]`).text()

  it('a project: the total and that row read "at least", with the AI budget preview off, and no other row does', async () => {
    const w = await mountPage(fixture(where({}, { mine_at_least_usd: '228.39' })))
    expect(amount(w, 'ACME-1')).toBe('at least $228.39')
    expect(amount(w, 'ENDED-1')).toBe('$92.51')
    expect(amount(w, 'untagged')).toBe('$22.10')
    expect(w.get('[data-testid="mtd-scalar"]').text()).toBe('at least $374.31')
    expect(w.get('[data-testid="usage-sentence"]').text()).toBe("You used at least $374.31 in July. At least $228.39 of it went on Acme Platform. $22.10 isn't on a project.")
    expect(w.get('[data-testid="incomplete-note"]').text()).toContain('no price yet')
  })

  it.each([
    ['a project has unpriced usage', () => where({}, { mine_at_least_usd: '228.39' })],
    ['Microsoft 365 credits have no price', () => ({ by_tool: { total_usd: '374.31', tools: [...fixture().by_tool.tools, { tool: 'm365-copilot', usd: '0.00', at_least_usd: '0.00', active_days: 1, credits: 9, unpriced_credits: 9 }] } })],
    ['figures are only late', () => ({ late_feeds: [{ name: 'GitHub Copilot', days: 2, since: '2026-07-12' }], hero_tiles: { window: { ...heroWindow, spark_partial: true }, tiles: heroTiles } })],
  ])('states no share of the total while %s', async (_n, over) => {
    const w = await mountPage(fixture(over()))
    expect(w.get('[data-testid="usage-sentence"]').text()).toMatch(/at least \$374\.31.*of it went on Acme Platform/)
    expect(w.get('[data-testid="usage-sentence"]').text()).not.toMatch(/most|largest/i)
    expect(w.get('[data-testid="where-bar-label"]').text()).toBe('your spend')
    for (const part of ['engagement-claude', 'context-residency-card']) {
      expect(w.get(`[data-testid="tool-row-claude"] [data-testid="${part}"]`).text(), part).not.toContain('%')
    }
    expect(w.get('[data-testid="engagement-claude"]').text()).toContain('$300.00')
    const firm = await mountPage()
    expect(firm.get('[data-testid="where-bar-label"]').text()).toBe('share of your spend')
    expect(firm.get('[data-testid="engagement-claude"]').text()).toContain('80%')
  })

  it('with nothing priced the headline says so and states no amount; the row reads Unknown', async () => {
    const tiles = [{ ...heroTiles[0], value_usd: '0.00' }, ...heroTiles.slice(1)]
    const w = await mountPage(fixture({
      hero_tiles: { window: heroWindow, tiles },
      by_tool: { total_usd: '0.00', tools: [{ tool: 'codex', usd: '0.00', at_least_usd: '0.00', active_days: 1 }] },
      where_it_went: { ...fixture().where_it_went, total_usd: '0.00', untagged_usd: '0.00', untagged_at_least_usd: '0.00', rows: [] },
    }))
    expect(w.get('[data-testid="usage-sentence"]').text()).toBe('Your usage in July has no price yet.')
    expect(w.text()).not.toContain('at least $0.00')
    expect(amount(w, 'untagged')).toBe('Unknown')
  })

  it('a priced part that rounds down to nothing is never "at least $0.00"', async () => {
    const w = await mountPage(fixture({
      hero_tiles: { window: heroWindow, tiles: [{ ...heroTiles[0], value_usd: '0.01', floor_usd: '0.00' }, ...heroTiles.slice(1)] },
      by_tool: { total_usd: '0.01', tools: [{ tool: 'codex', usd: '0.01', at_least_usd: '0.00', active_days: 1 }] },
      where_it_went: { ...fixture().where_it_went, total_usd: '0.01', untagged_usd: '0.01', untagged_at_least_usd: '0.00', rows: [] },
    }))
    expect(w.get('[data-testid="usage-sentence"]').text()).toBe('Your usage in July has no price yet.')
    expect(w.text()).not.toContain('at least $0.00')
  })

  const zero = { total_usd: '0.00', untagged_usd: '0.00', rows: [] }
  const zeroTiles = [{ ...heroTiles[0], value_usd: '0.00' }, ...heroTiles.slice(1)]
  it.each(['usage', 'chargeback'])('figures only late and nothing recorded, %s lens: says so, then the late line', async (lane) => {
    const w = await mountPage(fixture({
      headline: { ...fixture().headline, lane },
      late_feeds: [{ name: 'GitHub Copilot', days: 2, since: '2026-07-12' }],
      hero_tiles: { window: { ...heroWindow, spark_partial: true }, tiles: zeroTiles },
      by_tool: { total_usd: '0.00', tools: [] },
      where_it_went: { ...fixture().where_it_went, ...zero },
    }))
    expect(w.get('[data-testid="usage-sentence"]').text()).toBe('No usage recorded yet in July.')
    expect(w.get('[data-testid="late-feeds"]').text()).toContain('2 days late')
    expect(w.text()).not.toContain('at least $0.00')
  })

  it('Chargeback lens, nothing chargeable among the priced part: not known yet, never "at least $0.00"', async () => {
    const w = await mountPage(fixture({
      ...where({}, { mine_at_least_usd: '228.39' }),
      headline: { ...fixture().headline, lane: 'chargeback' },
      hero_tiles: { window: heroWindow, tiles: [{ ...zeroTiles[0], charge_incomplete: true }, ...zeroTiles.slice(1)] },
    }))
    expect(w.get('[data-testid="usage-sentence"]').text()).toBe("What is chargeable in July isn't fully known yet.")
    expect(w.get('[data-testid="incomplete-note"]').text()).toBe('Some usage has no price yet.')
    expect(w.text()).not.toContain('at least $0.00')
  })

  it.each([
    ['none of it', { value_usd: null }, "What is chargeable in July isn't fully known yet."],
    ['half a cent of it', { value_usd: '0.01', floor_usd: '0.00' }, "What is chargeable in July isn't fully known yet."],
    ['part of it', { value_usd: '12.35', floor_usd: '12.34' }, 'At least $12.34 of your usage is chargeable.'],
  ])('Chargeback lens where OpenAI priced %s: never a plain amount', async (_n, tile, want) => {
    const w = await mountPage(fixture({
      headline: { ...fixture().headline, lane: 'chargeback', mtd_usd: '99.00' },
      hero_tiles: { window: heroWindow, tiles: [{ key: 'chargeable', charge_incomplete: true, ...tile }, ...heroTiles.slice(1)] },
    }))
    expect(w.get('[data-testid="usage-sentence"]').text()).toBe(want)
    expect(w.get('[data-testid="incomplete-note"]').text()).toContain('Some usage has no price yet')
    expect(w.text()).not.toContain('$0.00 of your usage')
    expect(w.text()).not.toContain('$99.00')
  })

  it('Chargeback lens, the charge priced in full while other usage has no price: a plain amount and no note', async () => {
    const w = await mountPage(fixture({
      ...where({}, { mine_at_least_usd: '228.39' }),
      headline: { ...fixture().headline, lane: 'chargeback' },
      hero_tiles: { window: heroWindow, tiles: [{ key: 'chargeable', value_usd: '12.35', floor_usd: '12.34' }, ...heroTiles.slice(1)] },
    }))
    expect(w.get('[data-testid="usage-sentence"]').text()).toBe('$12.35 of your usage is chargeable.')
    expect(w.find('[data-testid="incomplete-note"]').exists()).toBe(false)
  })

  it.each([
    ['some of it', '22.10', '22.09', 'at least $22.09'],
    ['all of it', '0.00', '0.00', 'Unknown'],
  ])('on no project, %s with no price', async (_n, usd, floor, want) => {
    const w = await mountPage(fixture({ ...where({ untagged_usd: usd, untagged_at_least_usd: floor }), allowance_ask: { month: '2026-07', allowance_usd: '100.00', total_usd: usd, open_usd: usd, asked: false, tools: [], steps: [] } }))
    expect(amount(w, 'untagged')).toBe(want)
    expect(w.get('[data-testid="usage-sentence"]').text()).not.toContain('Unknown')
    expect(w.get('[data-testid="mtd-scalar"]').text()).toBe('at least $374.31')
    expect(w.find('[data-testid="over-allowance-quiet"]').exists()).toBe(false)
    expect(w.get('[data-testid="where-it-went"]').text()).not.toMatch(/within|nothing you need/i)
  })

  it('on no project, unpriced and the priced part over the allowance: over, and the ask follows the server', async () => {
    const mix = { ...fixture().mix, unallocated: { ...fixture().mix.unallocated, total_cost_usd: '144.95', at_least_usd: '144.95' } }
    const ask = { month: '2026-07', allowance_usd: '100.00', total_usd: '144.95', open_usd: '144.95', asked: false, tools: [], steps: [] as string[] }
    const base = { ...where({ untagged_usd: '144.95', untagged_at_least_usd: '144.95' }), mix }
    const quiet = await mountPage(fixture({ ...base, allowance_ask: ask }))
    expect(quiet.get('[data-testid="over-allowance-quiet"]').text()).toBe("Over the allowance. There's nothing you need to do.")
    expect(quiet.find('[data-testid="allowance-ask"]').exists()).toBe(false)
    const asked = await mountPage(fixture({ ...base, allowance_ask: { ...ask, asked: true, steps: ['tag-items'] } }))
    expect(asked.get('[data-testid="allowance-ask"]').text()).toContain('At least $144.95 still needs a project, over your $100.00 allowance.')
  })
})

describe('My usage: a read that failed', () => {
  it('the page itself: says it could not load, and shows no figure', async () => {
    const w = await mountPage(fixture(), null, false, {}, '', { usage: () => {} })
    expect(w.find('[data-testid="my-consumption-error"]').exists()).toBe(true)
    expect(w.find('[data-testid="month-band"]').exists()).toBe(false)
    expect((await mountPage()).find('[data-testid="my-consumption-error"]').exists()).toBe(false)
  })

  it('the AI budget: a banner names it and Retry reads it again, with every other figure still there', async () => {
    const read = vi.fn()
    const w = await mountPage(fixture(), null, false, {}, '', { ai: read })
    const banner = w.get('[data-testid="fetch-error-banner"]')
    expect(banner.text()).toContain('your AI usage')
    expect(w.get('[data-testid="mtd-scalar"]').text()).toBe('$374.31')
    read.mockClear()
    await banner.get('button').trigger('click')
    expect(read).toHaveBeenCalledTimes(1)
    expect((await mountPage()).findAll('[data-testid="fetch-error-banner"]').some((b) => b.text().includes('your AI usage'))).toBe(false)
  })
})
