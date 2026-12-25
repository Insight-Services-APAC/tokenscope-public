// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { defineComponent, ref, toValue, type MaybeRefOrGetter, type Ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { stubServerClock } from '../../helpers/server-clock'
import { fmtUtcDay } from '../../../app/composables/useFormat'
import ProjectPage from '../../../app/pages/projects/[code].vue'

type Payload = Record<string, unknown>

const payload = (over: Payload = {}): Payload => ({
  project: {
    id: '9a1e0000-0000-4000-8000-000000000001',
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
        teammate_id: '9a1e0000-0000-4000-8000-000000000101',
        display_name: 'Priya Iyer',
        email: 'priya@x.test',
        cost_usd: '300.00',
        tokens: 100,
        active_days: 10,
        cost_per_active_day: '30.00',
        last_event: '2026-08-10T10:00:00Z',
      },
      {
        teammate_id: '9a1e0000-0000-4000-8000-000000000102',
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
  },
  untagged_pressure: { conversations: 3, cost_usd: '42.00', tokens: 0 },
  providerStates: [{ vendor: 'anthropic', state: 'estimated', closeRun: false }],
  coverage: null,
  ...over,
})

const STUBS = {
  teleport: true,
  ProjectAssignmentsCard: true,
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
}

const TODAY = '2026-08-10T12:00:00Z'

const fmtUsd = (v: string | number) => `$${Number(v).toFixed(2)}`
const fmtPct = (v: number) => `${Math.round(v * 100)}%`
const fmtTokens = (v: number) => String(v)
const fmtTimeAgo = () => 'just now'

const routerReplace = vi.fn()
let projectPayload: Ref<Payload> | null = null
let reportMonth: Ref<string | null> | null = null
let reportPatch: ReturnType<typeof vi.fn> | null = null

type FetchOverrides = Record<string, { data: unknown; error: unknown; refresh?: () => unknown }>

async function mountPage(data: Payload, overrides: FetchOverrides = {}, hash = '') {
  projectPayload = null
  reportPatch = null
  reportMonth = null
  stubServerClock(TODAY)
  vi.stubGlobal('fmtUsd', fmtUsd)
  vi.stubGlobal('fmtPct', fmtPct)
  vi.stubGlobal('fmtTokens', fmtTokens)
  vi.stubGlobal('fmtTimeAgo', fmtTimeAgo)
  vi.stubGlobal('fmtUtcDay', fmtUtcDay)
  // why(invariant): with no observer the lower half of the page counts as seen at once.
  vi.stubGlobal('IntersectionObserver', undefined)
  vi.stubGlobal('useCookie', () => ref(null))
  vi.stubGlobal('useRoute', () => ({ params: { code: 'ACME-1' }, query: {}, hash }))
  vi.stubGlobal('useRouter', () => ({ replace: routerReplace }))
  vi.stubGlobal('useSession', () => ({ session: ref({ teammateId: '9a1e0000-0000-4000-8000-000000000101' }), ensure: async () => {} }))
  vi.stubGlobal('useReportState', () => ({
    month: (reportMonth ??= ref<string | null>(null)),
    from: ref<string | null>(null),
    to: ref<string | null>(null),
    src: ref<string | null>(null),
    patch: (reportPatch ??= vi.fn()),
  }))
  vi.stubGlobal('usePersonalLens', () => ref<'usage' | 'chargeback'>('usage'))
  vi.stubGlobal('useFetch', (url: MaybeRefOrGetter<string>) => {
    const u = toValue(url)
    const hit = Object.entries(overrides).find(([suffix]) => u.endsWith(suffix))?.[1]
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
      stubs: STUBS,
      mocks: { fmtUsd, fmtPct, fmtTokens, fmtTimeAgo },
    },
  })
  await flushPromises()
  // why(invariant): the people and their sessions are one press away, in a drawer.
  const people = w.find('[data-testid="open-people"]')
  if (people.exists()) await people.trigger('click')
  await flushPromises()
  return w
}

beforeEach(() => {
  stubServerClock(TODAY)
})
afterEach(() => {
  vi.unstubAllGlobals()
})


const SETUP = {
  today: '2026-08-10',
  settled_through: '2026-08-09',
  budget_end: {
    last_budget_day: '2026-08-31',
    project_last_day: '2026-11-30',
    days_left: 21,
    renewal: { monthly_usd: '2000.00', total_usd: '6000.00', months: 3, from: '2027-01-01T00:00:00.000000Z', until: '2027-03-31T12:00:00.000000Z', first_day: '2027-01-01', last_day: '2027-03-31', recent: { months: 3, average_usd: '1870.00' } },
  },
  getting_started: {
    day: 3,
    days: 14,
    checks: [
      { key: 'budget', ok: true, title: 'Budget set', detail: '$1000.00', action: null },
      { key: 'members', ok: false, title: '0 of 2 members are sending usage', detail: '2 members have no device sending usage yet.', action: 'open-members' },
      { key: 'repo', ok: false, title: 'No repo is tagged yet', detail: 'Run the command below in the repo.', action: 'copy-command' },
      { key: 'usage', ok: false, title: 'No usage tagged to this project yet', detail: '', action: null },
    ],
  },
}

const manager = () => payload({ viewer: { role: 'manager', access: 'member', budget_allocation_id: '9a1e0000-0000-4000-8000-0000000000b1', can_manage: true } })

describe('/projects/[code] budget end alert and getting started strip', () => {
  it('a manager sees both panels, and the setup route is read for them', async () => {
    const refresh = vi.fn()
    const w = await mountPage(manager(), { '/setup': { data: SETUP, error: null, refresh } })
    expect(w.find('[data-testid="budget-end-alert"]').exists()).toBe(true)
    expect(w.find('[data-testid="getting-started"]').exists()).toBe(true)
    expect(refresh).toHaveBeenCalled()
  })

  it('a contributor sees neither panel and the setup route is never read for them', async () => {
    const refresh = vi.fn()
    const w = await mountPage(payload(), { '/setup': { data: SETUP, error: null, refresh } })
    expect(w.find('[data-testid="budget-end-alert"]').exists()).toBe(false)
    expect(w.find('[data-testid="getting-started"]').exists()).toBe(false)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a manager with nothing to show gets neither panel', async () => {
    const w = await mountPage(manager(), { '/setup': { data: { ...SETUP, budget_end: null, getting_started: null }, error: null } })
    expect(w.find('[data-testid="budget-end-alert"]').exists()).toBe(false)
    expect(w.find('[data-testid="getting-started"]').exists()).toBe(false)
  })

  it('the members action on the strip opens the manage panel on its members tab', async () => {
    const w = await mountPage(manager(), { '/setup': { data: SETUP, error: null } })
    await w.find('[data-testid="getting-started-open"]').trigger('click')
    await w.find('[data-testid="getting-started-see-members"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="project-manage"]').exists()).toBe(true)
    expect(w.find('[data-testid="project-manage"]').attributes('data-tab')).toBe('members')
  })
})
