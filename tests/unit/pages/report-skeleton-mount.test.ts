// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { defineComponent, ref, computed, type Ref } from 'vue'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { stubServerClock } from '../../helpers/server-clock'
import { fmtUtcDay } from '../../../app/composables/useFormat'
import { monthResponse, sessionsResponse } from '../../helpers/my-usage'
import ConsumptionPage from '../../../app/pages/usage/index.vue'
import ProjectsPage from '../../../app/pages/projects/index.vue'
import ProjectPage from '../../../app/pages/projects/[code].vue'
import { projectCard } from '../../helpers/project-card'

const SKELETON = '[data-testid="report-skeleton"]'
const MONEY_RE = /\$\d/

const passThrough = (tag: string) => ({
  template: `<div data-stub="${tag}"><slot /><slot name="actions" /></div>`,
})

const STUBS = {
  ProjectsWaiting: true,
  ProjectRequestsPanel: true,
  InfoDot: true,
  teleport: true,
  ProjectAssignmentsCard: true,
  UiPageHead: passThrough('page-head'),
  UiCard: passThrough('card'),
  UiEyebrow: passThrough('eyebrow'),
  UiBadge: passThrough('badge'),
  UiButton: passThrough('button'),
  UiEmptyState: true,
  UiPbar: true,
  NuxtLink: passThrough('link'),
  UsageWindowToggle: true,
  DateRangeControl: { template: '<div data-testid="date-range-control" />' },
  ChartRankedBar: true,
  ChartsStackedBars: true,
  ChartsDonutChart: true,
  MeLensDisclosure: true,
  ReportingLaneToggle: true,
  SessionDetailDrawer: true,
  ActivityDetailDrawer: true,
}

const FORMAT_MOCKS = {
  fmtUsd: (n: number | string | null | undefined) =>
    n == null || n === '' || !Number.isFinite(Number(n))
      ? '—'
      : `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
  fmtTokens: (n: number) => String(n),
  fmtTimeAgo: () => 'just now',
}

function stubGlobals(fetchState: { data: Ref<unknown>; pending: Ref<boolean> }) {
  vi.stubGlobal('fmtUsd', FORMAT_MOCKS.fmtUsd)
  vi.stubGlobal('fmtPct', (v: number) => `${Math.round(v * 100)}%`)
  vi.stubGlobal('fmtTokens', FORMAT_MOCKS.fmtTokens)
  vi.stubGlobal('fmtTimeAgo', FORMAT_MOCKS.fmtTimeAgo)
  vi.stubGlobal('fmtUtcDay', fmtUtcDay)
  vi.stubGlobal('useReportState', () => ({
    month: ref<string | null>(null),
    from: ref<string | null>(null),
    to: ref<string | null>(null),
    src: ref<string | null>(null),
    patch: vi.fn(),
  }))
  vi.stubGlobal('useSession', () => ({
    session: ref({ teammateId: 't1', displayName: 'Priya' }),
    ensure: async () => {},
  }))
  // why(invariant): with no observer the lower half of the page counts as seen at once.
  vi.stubGlobal('IntersectionObserver', undefined)
  vi.stubGlobal('useCookie', () => ref(null))
  vi.stubGlobal('useRoute', () => ({ params: { code: 'ACME-1' }, query: {} }))
  vi.stubGlobal('useRouter', () => ({ replace: vi.fn() }))
  vi.stubGlobal('$fetch', vi.fn(async () => sessionsResponse()))
  vi.stubGlobal('useState', (_key: string, init: () => unknown) => ref(init()))
  vi.stubGlobal('usePersonalLens', () => ref<'usage' | 'chargeback'>('usage'))
  vi.stubGlobal('useRefreshOnVisible', () => {})
  stubServerClock()
  vi.stubGlobal('usePersonalLens', () => ref<'usage' | 'chargeback'>('usage'))
  vi.stubGlobal('useLazyFetch', () => ({ data: ref({ projects: [] }), pending: ref(false), error: ref(null), status: ref('success'), refresh: vi.fn() }))
  vi.stubGlobal('useFetch', (_url: string, _opts?: { query?: { value?: Record<string, unknown> } }) => {
    void computed(() => _opts?.query?.value ?? {}).value
    return { data: fetchState.data, pending: fetchState.pending, error: ref(null), status: computed(() => (fetchState.pending.value ? 'pending' : 'success')), refresh: vi.fn() }
  })
}

async function mountPage(Page: unknown, fetchState: { data: Ref<unknown>; pending: Ref<boolean> }) {
  vi.stubGlobal('useCookie', () => ref(null))
  stubGlobals(fetchState)
  const Parent = defineComponent({
    components: { Page: Page as ReturnType<typeof defineComponent> },
    template: '<Suspense><Page /></Suspense>',
  })
  const w = mount(Parent, { global: { stubs: STUBS, mocks: FORMAT_MOCKS } })
  await flushPromises()
  return w
}

function expectSettled(w: VueWrapper) {
  expect(w.find(SKELETON).exists()).toBe(false)
  expect(MONEY_RE.test(w.text())).toBe(true)
}

afterEach(() => vi.unstubAllGlobals())

describe('/projects — ReportSkeleton replaces Loading… (D13)', () => {
  it('renders the skeleton while pending, with no Loading prose', async () => {
    const w = await mountPage(ProjectsPage, { data: ref(null), pending: ref(true) })
    expect(w.find(SKELETON).exists()).toBe(true)
    expect(w.text()).not.toContain('Loading…')
  })

  it('renders NO skeleton once data is in — settle() holds', async () => {
    const w = await mountPage(ProjectsPage, {
      data: ref({ projects: [projectCard()], total: 1, untagged_usd: '0.00' }),
      pending: ref(false),
    })
    expectSettled(w)
  })
})

const projectPayload = {
  project: { id: '9a1e0000-0000-4000-8000-000000000001', code: 'ACME-1', display_name: 'Acme Platform', type: 'billable', wbs_code: null, end_date: null, ended: false },
  viewer: { role: 'member', access: 'member', budget_allocation_id: null },
  window: {
    from: '2026-08-01',
    to: '2026-08-31',
    is_month: true,
    month: '2026-08',
    days_elapsed: 10,
    days_in_window: 31,
  },
  budget: { window_cost_usd: '165.00', allocation_usd: '500.00' },
  velocity: { current_week_usd: '10.00', trailing_mean_usd: '10.00', delta_pct: 0, is_flagged: false },
  lane_coverage: {
    otel_usd: '120.00',
    reconciled_usd: '45.00',
    assigned_usd: '0.00',
    assigned_people: 0,
    member_ingest_only_usd: '0.00',
    member_ingest_only_tools: [],
  },
  team: { members: [], assigned: [], assigned_usd: '0.00', assigned_people: 0, member_count: 2 },
  untagged_pressure: { conversations: 0, cost_usd: '0.00', tokens: 0 },
  providerStates: [{ vendor: 'anthropic', state: 'estimated', closeRun: false }],
  coverage: null,
}

describe('/projects/[code] — ReportSkeleton replaces Loading… (D13)', () => {
  it('renders the skeleton while pending, with no Loading prose', async () => {
    const w = await mountPage(ProjectPage, { data: ref(null), pending: ref(true) })
    expect(w.find(SKELETON).exists()).toBe(true)
    expect(w.text()).not.toContain('Loading…')
  })

  it('renders NO skeleton once data is in — settle() holds', async () => {
    const w = await mountPage(ProjectPage, { data: ref(projectPayload), pending: ref(false) })
    expectSettled(w)
  })
})

describe('/usage — ReportSkeleton replaces Loading… (D13)', () => {
  it('renders the skeleton while pending, with no Loading prose', async () => {
    const w = await mountPage(ConsumptionPage, { data: ref(null), pending: ref(true) })
    expect(w.find(SKELETON).exists()).toBe(true)
    expect(w.text()).not.toContain('Loading…')
  })

  it('renders NO skeleton once data is in — settle() holds', async () => {
    const w = await mountPage(ConsumptionPage, { data: ref(monthResponse()), pending: ref(false) })
    expectSettled(w)
  })
})
