// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { defineComponent, ref, toValue, type MaybeRefOrGetter, type Ref } from 'vue'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { stubServerClock } from '../../helpers/server-clock'
import { fmtPct, fmtTokens, fmtUsd, fmtUtcDay } from '../../../app/composables/useFormat'
import ProjectPage from '../../../app/pages/projects/[code].vue'

type Payload = Record<string, unknown>

const PRIYA = '9a1e0000-0000-4000-8000-000000000101'
const BEN = '9a1e0000-0000-4000-8000-000000000102'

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
        teammate_id: PRIYA,
        display_name: 'Priya Iyer',
        email: 'priya@x.test',
        cost_usd: '300.00',
        tokens: 100,
        active_days: 10,
        cost_per_active_day: '30.00',
        last_event: '2026-08-10T10:00:00Z',
      },
      {
        teammate_id: BEN,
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
  copilot_by_repository: { bound_repositories: 0, lines: [] },
  copilot_surfaces: null,
  untagged_pressure: { conversations: 3, cost_usd: '42.00', tokens: 0 },
  providerStates: [{ vendor: 'anthropic', state: 'estimated', closeRun: false }],
  coverage: null,
  ...over,
})

const STUBS = {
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

const fmtTimeAgo = () => 'just now'

const routerReplace = vi.fn()
let projectPayload: Ref<Payload> | null = null
let reportMonth: Ref<string | null> | null = null
let reportPatch: ReturnType<typeof vi.fn> | null = null

let fetchCalls: { url: string; opts: Record<string, unknown> }[] = []
let lineReads: { url: string; query: Record<string, unknown> }[] = []
let extraStubs: Record<string, unknown> = {}

const NO_LINES = { lines: [], more: false, limit: 500, total_usd: '0.00', listed_usd: '0.00', viewer: 'self' }

type FetchOverrides = Record<string, { data: unknown; error: unknown; refresh?: () => unknown }>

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
  vi.stubGlobal('useSession', () => ({ session: ref({ teammateId: PRIYA }), ensure: async () => {} }))
  vi.stubGlobal('useReportState', () => ({
    month: (reportMonth ??= ref<string | null>(null)),
    from: ref<string | null>(null),
    to: ref<string | null>(null),
    src: ref<string | null>(null),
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
  lineReads = []
  vi.stubGlobal('useLazyFetch', (url: MaybeRefOrGetter<string>, opts: { query: MaybeRefOrGetter<Record<string, unknown>> }) => {
    lineReads.push({ url: toValue(url), query: toValue(opts.query) })
    return { data: ref(NO_LINES), error: ref(null), refresh: vi.fn() }
  })
  const Parent = defineComponent({
    components: { ProjectPage },
    template: '<Suspense><ProjectPage /></Suspense>',
  })
  const w = mount(Parent, {
    global: {
      stubs: { ...STUBS, ...extraStubs },
      mocks: { fmtUsd, fmtPct, fmtTokens, fmtTimeAgo },
    },
  })
  await flushPromises()
  return w
}

const flat = (el: { text: () => string }) => el.text().replace(/\s+/g, ' ')
const openMore = (w: VueWrapper) => w.find('[data-testid="project-more"]').trigger('click')
async function openManage(w: VueWrapper) {
  await openMore(w)
  await w.find('[data-testid="project-manage-open"]').trigger('click')
}

const OUTLOOK_STUB = { ProjectOutlook: { name: 'ProjectOutlook', props: ['outlook', 'state', 'assignedFreshness'], template: '<div data-testid="outlook-stub" />' } }
const MONTH_FRAME = { kind: 'month', from: '2026-08-01', to: '2026-08-31', today: '2026-08-10', since_label: 'this month' }
const PROJECT_FRAME = { kind: 'project', from: '2026-06-01', to: '2026-12-31', today: '2026-08-10', since_label: 'since 1 June' }

async function mountWithOutlook(data: Payload, outlook: Payload, overrides: FetchOverrides = {}) {
  extraStubs = OUTLOOK_STUB
  try {
    return await mountPage(data, { '/outlook': { data: { sentence: 'ok', agents_linked: 0, ...outlook }, error: null }, ...overrides })
  } finally {
    extraStubs = {}
  }
}

beforeEach(() => {
  stubServerClock(TODAY)
})
afterEach(() => {
  vi.unstubAllGlobals()
})

const MANAGER = {
  viewer: { role: 'manager' as const, access: 'member' as const, budget_allocation_id: '9a1e0000-0000-4000-8000-0000000000b1', can_manage: true },
}
const OBSERVER = {
  viewer: { role: 'member', access: 'cou-owner', budget_allocation_id: null, can_manage: false },
}

describe('/projects/[code]: the heading names the period the figures cover', () => {
  const periodOf = async (window: Payload) => {
    const w = await mountPage(payload({ window: { ...(payload().window as Payload), ...window } }))
    return w.find('[data-testid="project-period"]').text()
  }

  it('names a month still filling up to today, so it never reads as a whole month', async () => {
    expect(await periodOf({})).toBe('· August, to 10 Aug')
  })

  it('names a whole month by itself and a chosen range by its own days', async () => {
    expect(await periodOf({ from: '2026-07-01', to: '2026-07-31', month: '2026-07' })).toBe('· July 2026')
    expect(await periodOf({ from: '2026-07-10', to: '2026-08-05', is_month: false, month: null })).toBe('· 10 Jul to 5 Aug 2026')
  })

  it('marks figures that are still estimated', async () => {
    const w = await mountPage(payload())
    expect(w.find('[data-testid="cc-header-notes-trigger"]').text()).toBe('Estimated')
  })
})

describe('/projects/[code]: who sees whom in the people list', () => {
  const row = (w: VueWrapper, id: string) => w.find(`[data-testid="person-${id}"]`)
  const toggle = (w: VueWrapper, id: string) => w.find(`[data-testid="person-toggle-${id}"]`)

  it('a member sees what each person used and opens only their own row', async () => {
    const w = await mountPage(payload())
    expect(flat(row(w, PRIYA))).toContain('You · 10 days · last just now')
    expect(flat(row(w, PRIYA))).toContain('$300.00')
    expect(flat(row(w, BEN))).toContain('Ben Ali · 5 days · last just now')
    expect(flat(row(w, BEN))).toContain('$100.00')
    expect(toggle(w, PRIYA).exists()).toBe(true)
    expect(toggle(w, BEN).exists()).toBe(false)
  })

  it("reads a person's sessions only when the row is opened, for that person and the period shown", async () => {
    const w = await mountPage(payload())
    expect(lineReads).toEqual([])
    await toggle(w, PRIYA).trigger('click')
    expect(lineReads).toEqual([{ url: '/api/v1/me/projects/ACME-1/spend-lines', query: { month: '2026-08', person: PRIYA } }])
    expect(w.find(`[data-testid="person-facts-${PRIYA}"]`).text()).toBe('$30.00 a day used · 100 tokens · 75% of the spend')
  })

  it('states no share of a total that leaves something out', async () => {
    const w = await mountPage(payload({ budget: { window_cost_usd: '400.00', allocation_usd: '1000.00', lower_bound: true } }))
    await toggle(w, PRIYA).trigger('click')
    expect(w.find(`[data-testid="person-facts-${PRIYA}"]`).text()).toBe('$30.00 a day used · 100 tokens')
  })

  it("the project's manager opens everyone", async () => {
    const w = await mountPage(payload(MANAGER))
    await toggle(w, BEN).trigger('click')
    expect(lineReads.map((r) => r.query.person)).toEqual([BEN])
    expect(toggle(w, PRIYA).exists()).toBe(true)
  })

  it("someone who may manage without being the project's manager still opens only their own row", async () => {
    const w = await mountPage(payload({ viewer: { ...MANAGER.viewer, role: 'member' } }))
    expect(toggle(w, PRIYA).exists()).toBe(true)
    expect(toggle(w, BEN).exists()).toBe(false)
  })

  it('an observer with usage of their own sees their row, and the others as one line without it', async () => {
    const [mine] = (payload().team as { members: Payload[] }).members
    const w = await mountPage(payload({ ...OBSERVER, team: { members: [mine], assigned: [], assigned_usd: '0.00', assigned_people: 0, member_count: 2, others: { cost_usd: '100.00' } } }))
    expect(toggle(w, PRIYA).exists()).toBe(true)
    const note = flat(w.find('[data-testid="team-owner-aggregate-note"]'))
    expect(note).toContain('1 person besides you')
    expect(note).toContain('$100.00')
  })

  it('an observer gets a count and an amount, no names, no rows and no export', async () => {
    const w = await mountPage(
      payload({ ...OBSERVER, team: { members: [], assigned: [], assigned_usd: '0.00', assigned_people: 0, member_count: 2, others: { cost_usd: '400.00', lower_bound: true } } }),
    )
    const note = flat(w.find('[data-testid="team-owner-aggregate-note"]'))
    expect(note).toContain('2 people')
    expect(note).toContain('at least $400.00')
    expect(note).toContain("Only the project's own people see who.")
    expect(w.findAll('[data-testid^="person-"]')).toHaveLength(0)
    await openMore(w)
    expect(w.find('[data-testid="date-range-control"]').exists()).toBe(true)
    expect(w.find('[data-testid="export-csv-button"]').exists()).toBe(false)
  })

  it('dates, print and the export sit behind More', async () => {
    const w = await mountPage(payload())
    const ids = ['date-range-control', 'print-button', 'export-csv-button']
    for (const id of ids) expect(w.find(`[data-testid="${id}"]`).exists(), id).toBe(false)
    await openMore(w)
    for (const id of ids) expect(w.find(`[data-testid="${id}"]`).exists(), id).toBe(true)
  })

  it('says so when nobody has spent in the period', async () => {
    const w = await mountPage(payload({ team: { members: [], assigned: [], assigned_usd: '0.00', assigned_people: 0, member_count: 0 } }))
    expect(w.find('[data-testid="project-people"]').text()).toContain('No spend in this period yet.')
  })

  it.each([{ agent_cost_usd: '12.00' }, { agent_cost_usd: '0.00', agent_incomplete: true }])('an agent that cost something, or an unknown amount, is spend: %o', async (budget) => {
    const p = payload({ team: { members: [], assigned: [], assigned_usd: '0.00', assigned_people: 0, member_count: 0 } })
    p.budget = { ...(p.budget as Payload), ...budget }
    const w = await mountPage(p)
    expect(w.find('[data-testid="people-agents"]').exists()).toBe(true)
    expect(w.find('[data-testid="project-people"]').text()).not.toContain('No spend')
  })
})

describe('/projects/[code]: assigned lines beside the subtotal', () => {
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
  const withTeam = (over: Payload) => payload({ team: { ...(payload().team as Payload), ...over } })

  it('draws the hidden lines as one "Other assignments" amount when the server sends it', async () => {
    const w = await mountPage(
      withTeam({
        assigned: [line(A, 7, '109.00'), line(B, 2, null), line(C, 3, null)],
        assigned_other: { assignments: 2, cost_usd: '16.42' },
        assigned_usd: '125.42',
        assigned_people: 12,
      }),
    )
    expect(w.findAll('[data-testid="team-assigned-line"]')).toHaveLength(3)
    expect(w.findAll('[data-testid="team-assigned-withheld"]')).toHaveLength(2)
    const other = flat(w.find('[data-testid="team-assigned-other"]'))
    expect(other).toContain('Other assignments')
    expect(other).toContain('the 2 with no amount, together')
    expect(other).toContain('$16.42')
    const subtotal = flat(w.find('[data-testid="team-assigned-subtotal"]'))
    expect(subtotal).toContain('12 people')
    expect(subtotal).toContain('$125.42')
  })

  it('each assigned amount says for itself that it leaves out usage with no price, whatever the total says', async () => {
    const w = await mountPage(
      withTeam({
        assigned: [{ ...line(A, 7, '109.00'), lower_bound: true }, { ...line(B, 6, '0.00'), lower_bound: true }, line(C, 6, '3.00')],
        assigned_other: { assignments: 2, cost_usd: '0.00', lower_bound: true },
        assigned_usd: '112.00',
        assigned_lower_bound: true,
        assigned_people: 12,
      }),
    )
    const [first, second, third] = w.findAll('[data-testid="team-assigned-line"]').map((l) => flat(l))
    expect(first).toContain('at least $109.00')
    expect(second).toContain('Unknown')
    expect(third).toContain('$3.00')
    expect(third).not.toContain('at least')
    expect(flat(w.find('[data-testid="team-assigned-other"]'))).toContain('Unknown')
    expect(flat(w.find('[data-testid="team-assigned-subtotal"]'))).toContain('at least $112.00')
  })

  it('draws no line amount and no "Other assignments" when the server sends neither', async () => {
    const w = await mountPage(
      withTeam({ assigned: [line(A, 7, null), line(B, 2, null)], assigned_other: null, assigned_usd: '119.42', assigned_people: 9 }),
    )
    expect(w.findAll('[data-testid="team-assigned-withheld"]')).toHaveLength(2)
    expect(w.find('[data-testid="team-assigned-other"]').exists()).toBe(false)
    expect(flat(w.find('[data-testid="team-assigned-subtotal"]'))).toContain('$119.42')
    expect(w.findAll('[data-testid="team-assigned-line"]').map((l) => flat(l)).join(' ')).not.toContain('$')
  })

  it('leaves the total out for one assignment that shows the same amount, and keeps its note on that line', async () => {
    const behind = { state: 'behind', as_of: null }
    const w = await mountPage(withTeam({ assigned: [line(A, 7, '109.00')], assigned_other: null, assigned_usd: '109.00', assigned_people: 7, assigned_freshness: behind }))
    expect(w.find('[data-testid="team-assigned-subtotal"]').exists()).toBe(false)
    const only = w.get('[data-testid="team-assigned-line"]')
    expect(flat(only)).toContain('$109.00')
    expect(only.get('[data-testid="assigned-freshness"]').text()).toContain('these figures are behind')
  })

  it.each([
    ['its amount is not shown', null, '16.42'],
    ['the total is not the same amount', '109.00', '125.42'],
  ])('keeps the total for one assignment when %s', async (_, cost, total) => {
    const w = await mountPage(withTeam({ assigned: [line(A, 7, cost)], assigned_other: null, assigned_usd: total, assigned_people: 7, assigned_freshness: { state: 'behind', as_of: null } }))
    expect(flat(w.get('[data-testid="team-assigned-subtotal"]'))).toContain(`$${total}`)
    expect(w.findAll('[data-testid="assigned-freshness"]')).toHaveLength(1)
  })

  it('says when the assigned figures are behind, even with none in the period', async () => {
    const w = await mountPage(withTeam({ assigned_freshness: { state: 'behind', as_of: null } }))
    expect(w.find('[data-testid="team-assigned-subtotal"] [data-testid="assigned-freshness"]').text()).toContain('these figures are behind')
    expect((await mountPage(payload())).find('[data-testid="team-assigned-subtotal"]').exists()).toBe(false)
  })

  it('gives the total above the list the same warning', async () => {
    const w = await mountWithOutlook(withTeam({ assigned_freshness: { state: 'behind', as_of: null } }), {})
    expect(w.findComponent({ name: 'ProjectOutlook' }).props('assignedFreshness')).toEqual({ state: 'behind', as_of: null })
  })
})

describe('/projects/[code]: usage beside the total', () => {
  const excluded = {
    lane_coverage: { ...(payload().lane_coverage as Payload), member_ingest_only_usd: '33.00', member_ingest_only_tools: ['claude-cowork'] },
  }

  it('names usage that can go on no project, and keeps it out of the total', async () => {
    const w = await mountWithOutlook(payload(excluded), { frame: PROJECT_FRAME })
    expect(flat(w.find('[data-testid="lane-excluded-bucket"]'))).toContain("$33.00 more can't be put on any project (claude-cowork).")
    expect(flat(w.find('[data-testid="people-total"]'))).toBe('In all$400.00')
  })

  it("says it is each person's own total, not to be summed across projects", async () => {
    const note = flat((await mountPage(payload(excluded))).find('[data-testid="lane-excluded-non-additive"]'))
    expect(note).toContain("These people's own totals")
    expect(note).toContain("don't add it up across projects")
  })

  it('names the untagged sessions that may belong here', async () => {
    const w = await mountPage(payload())
    expect(flat(w.find('[data-testid="untagged-pressure"]'))).toContain('3 more sessions by these people ($42.00) may belong here.')
  })

  it('says nothing about either when there is none', async () => {
    const w = await mountPage(payload({ untagged_pressure: { conversations: 0, cost_usd: '0.00', tokens: 0 } }))
    expect(w.find('[data-testid="lane-excluded-bucket"]').exists()).toBe(false)
    expect(w.find('[data-testid="untagged-pressure"]').exists()).toBe(false)
  })

  it('draws the Copilot cards only when they have lines', async () => {
    const empty = await mountPage(payload({ copilot_by_repository: { bound_repositories: 2, lines: [] }, copilot_surfaces: [] }))
    expect(empty.find('[data-testid="copilot-surfaces"]').exists()).toBe(false)
    expect(empty.find('[data-testid="copilot-by-repository"]').exists()).toBe(false)
    const full = await mountPage(
      payload({
        copilot_by_repository: { bound_repositories: 1, lines: [{ month: '2026-08-01', repository: 'acme/platform', cost_usd: '12.00' }] },
        copilot_surfaces: [{ surface: 'code-review', label: 'Code review', cost_usd: '7.00' }],
      }),
    )
    expect(flat(full.find('[data-testid="copilot-surface-code-review"]'))).toContain('$7.00')
    expect(flat(full.find('[data-testid="copilot-by-repository-line"]'))).toContain('acme/platform')
  })
})

describe('/projects/[code]: the people list where the headline counts other days', () => {
  const NOTE = 'dollars incomplete: no credit price for 2026-03'
  const incomplete = { budget: { window_cost_usd: '400.00', allocation_usd: '1000.00', dollars_incomplete: NOTE } }

  it('names its own period, states its own total and says when that total is incomplete', async () => {
    const w = await mountWithOutlook(payload(incomplete), { frame: PROJECT_FRAME })
    expect(w.find('[data-testid="project-people"] h2').text()).toBe('Who and what: 2 people, August, to 10 Aug')
    expect(flat(w.find('[data-testid="people-total"]'))).toContain('$400.00')
    expect(w.find('[data-testid="project-hero-incomplete"]').text()).toBe(NOTE)
  })

  it("a changed month never keeps the last month's sentence while the new one is read", async () => {
    const w = await mountWithOutlook(payload(), { frame: MONTH_FRAME })
    const shown = () => w.findComponent({ name: 'ProjectOutlook' }).props()
    expect(shown().state).toBe('ready')
    reportMonth!.value = '2026-07'
    await flushPromises()
    expect(shown()).toMatchObject({ state: 'loading', outlook: null })
  })

  it('leaves the total and its note to the headline when both count the same month', async () => {
    const w = await mountWithOutlook(payload(incomplete), { frame: MONTH_FRAME })
    expect(w.find('[data-testid="project-people"] h2').text()).toBe('Who and what: 2 people')
    expect(w.find('[data-testid="people-total"]').exists()).toBe(false)
    expect(w.find('[data-testid="project-hero-incomplete"]').exists()).toBe(false)
  })
})

describe('/projects/[code]: a rise and who is behind it', () => {
  const change = (over: Payload = {}) => ({
    team: {
      ...(payload().team as Payload),
      change: {
        label: 'vs last month', days: 9, empty_reason: null, mover_sentence: null, mover_teammate_id: null, can_ask: false,
        members: {
          [PRIYA]: { previous_usd: '200.00', current_usd: '300.00', change_pct: 50, change_usd: '100.00' },
          [BEN]: { previous_usd: '0.00', current_usd: '100.00', change_pct: null, change_usd: '100.00' },
        },
        ...over,
      },
    },
  })
  const SENTENCE = 'Ben Ali accounts for 60% of the 50% rise against the first 9 settled days of last month, up $100 from $0 to $100.'
  const flagged = { velocity: { current_week_usd: '15.00', trailing_mean_usd: '10.00', delta_pct: 0.5, is_flagged: true } }

  it('shows each person\'s change, and "new" for someone with nothing to compare', async () => {
    const w = await mountPage(payload(change()))
    expect(w.find(`[data-testid="person-change-${PRIYA}"]`).text()).toBe('+50% vs last month')
    expect(w.find(`[data-testid="person-change-${BEN}"]`).text()).toBe('new')
  })

  it('compares nothing for someone with usage that has no price', async () => {
    const p = payload(change())
    const team = p.team as { members: Payload[] }
    team.members = team.members.map((m) => (m.teammate_id === PRIYA ? { ...m, lower_bound: true } : m))
    const w = await mountPage(p)
    expect(w.find(`[data-testid="person-change-${PRIYA}"]`).text()).toBe('Not known')
    expect(w.find(`[data-testid="person-change-${BEN}"]`).text()).toBe('new')
  })

  it('a price missing only last month makes the change not known too, never "new"', async () => {
    const members = { [PRIYA]: { previous_usd: '0.00', current_usd: '40.00', change_pct: null, change_usd: null, incomplete: true } }
    const w = await mountPage(payload(change({ members })))
    expect(w.find(`[data-testid="person-change-${PRIYA}"]`).text()).toBe('Not known')
  })

  it('a change against last month names the settled days both sides cover (issue 985)', async () => {
    const w = await mountPage(payload(change()))
    expect(flat(w.find('[data-testid="project-people"]'))).toContain('first 9 settled days')
  })

  it('shows no change when there is nothing to compare', async () => {
    const w = await mountPage(payload(change({ empty_reason: 'no settled day to compare yet', days: 0 })))
    expect(w.findAll('[data-testid^="person-change-"]')).toHaveLength(0)
  })

  it('says once who is behind a rise: in the notice when spend is flagged, above the list otherwise', async () => {
    const mover = change({ mover_sentence: SENTENCE, mover_teammate_id: BEN })
    const notice = await mountPage(payload({ ...mover, ...flagged }))
    expect(flat(notice.find('[data-testid="velocity-flag"]'))).toContain('the last 7 settled days are 50% above the 4-week average.')
    expect(notice.findAll('[data-testid="team-mover-sentence"]')).toHaveLength(1)
    expect(notice.find('[data-testid="velocity-flag"] [data-testid="team-mover-sentence"]').text()).toBe(SENTENCE)
    const calm = await mountPage(payload(mover))
    expect(calm.find('[data-testid="velocity-flag"]').exists()).toBe(false)
    expect(calm.find('[data-testid="project-people"] [data-testid="team-mover-sentence"]').text()).toBe(SENTENCE)
  })

  it('offers to ask the person only when the server says the viewer may', async () => {
    const mover = { mover_sentence: SENTENCE, mover_teammate_id: BEN }
    expect((await mountPage(payload(change(mover)))).find('[data-testid="ask-button"]').exists()).toBe(false)
    expect((await mountPage(payload({ ...MANAGER, ...change({ ...mover, can_ask: true }) }))).find('[data-testid="ask-button"]').exists()).toBe(true)
  })
})

function testidSet(w: VueWrapper): Set<string> {
  return new Set(
    w.findAll('[data-testid]').map((n) => n.attributes('data-testid') as string),
  )
}

describe('/projects/[code]: who may ask for budget and who may manage', () => {
  it('a member gets Request more budget; a cou-owner observer gets neither button', async () => {
    expect((await mountPage(payload())).find('[data-testid="project-request-budget"]').exists()).toBe(true)
    const owner = await mountPage(payload(OBSERVER))
    await openMore(owner)
    expect(owner.find('[data-testid="project-request-budget"]').exists()).toBe(false)
    expect(owner.find('[data-testid="project-manage-open"]').exists()).toBe(false)
  })

  it('a failed budget-request load reaches the request drawer and the Manage drawer as an error, not as an empty list', async () => {
    const failedLoad = { '/budget-requests': { data: undefined, error: { statusCode: 500 } } }
    const member = await mountPage(payload(), failedLoad)
    await member.find('[data-testid="project-request-budget"]').trigger('click')
    expect(member.find('[data-testid="budget-request-card"]').attributes('data-requests-state')).toBe('error')
    const stateFor = async (overrides: FetchOverrides) => {
      const w = await mountPage(payload(MANAGER), overrides)
      await openManage(w)
      return w.find('[data-testid="project-manage"]').attributes('data-requests-state')
    }
    expect(await stateFor(failedLoad)).toBe('error')
    expect(await stateFor({ '/budget-requests': { data: undefined, error: null } })).toBe('loading')
    expect(await stateFor({ '/budget-requests': { data: { mine: [], pending: [] }, error: null } })).toBe('ready')
  })

  it("the project's manager gets Manage instead of Request more budget, opens the other rows, and nothing else differs", async () => {
    const member = await mountPage(payload())
    await openMore(member)
    const memberSet = testidSet(member)
    const pm = await mountPage(payload(MANAGER))
    await openMore(pm)
    const pmSet = testidSet(pm)
    const extra = [...pmSet].filter((t) => !memberSet.has(t)).sort()
    const missing = [...memberSet].filter((t) => !pmSet.has(t))
    expect(extra).toEqual([`person-toggle-${BEN}`, 'project-manage-open'])
    expect(missing).toEqual(['project-request-budget'])
  })

  it('Manage follows can_manage, not the assignment role alone', async () => {
    const w = await mountPage(
      payload({ viewer: { role: 'manager', access: 'member', budget_allocation_id: null, can_manage: false } }),
    )
    await openMore(w)
    expect(w.find('[data-testid="project-manage-open"]').exists()).toBe(false)
    expect(w.find('[data-testid="project-request-budget"]').exists()).toBe(true)
  })
})

const request = (id: string, status: string) => ({
  id: `9a1e0000-0000-4000-8000-00000000${id}`,
  project_id: '9a1e0000-0000-4000-8000-000000000001',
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

describe('/projects/[code]: budget requests and the Manage drawer (#477)', () => {
  afterEach(() => routerReplace.mockClear())

  it('a manager reads how many requests wait, and Manage opens on Budget requests when any do', async () => {
    const w = await mountPage(payload(MANAGER), twoWaiting)
    expect(flat(w.find('[data-testid="project-requests-waiting"]'))).toContain('2 budget requests waiting.')
    expect(shown(w, 'project-manage-drawer')).toBe(false)
    await openManage(w)
    const drawer = w.find('[data-testid="project-manage-drawer"]')
    expect(drawer.find('[role="dialog"]').attributes('aria-modal')).toBe('true')
    expect(drawer.text()).toContain('Manage this project')
    expect(drawer.text()).toContain('Acme Platform')
    expect(w.find('[data-testid="project-manage"]').attributes('data-tab')).toBe('requests')
  })

  it('Review in the waiting line opens Manage on Budget requests', async () => {
    const w = await mountPage(payload(MANAGER), twoWaiting)
    await w.find('[data-testid="project-requests-waiting"] button').trigger('click')
    expect(shown(w, 'project-manage-drawer')).toBe(true)
    expect(w.find('[data-testid="project-manage"]').attributes('data-tab')).toBe('requests')
  })

  it('the waiting line gives way to the requests the outlook already lists', async () => {
    const w = await mountWithOutlook(payload(MANAGER), { frame: MONTH_FRAME, requests: { items: [request('0e01', 'pending')] } }, twoWaiting)
    expect(w.find('[data-testid="project-requests-waiting"]').exists()).toBe(false)
  })

  it('no waiting line at zero, while loading or after a failed load, and Manage opens on Budget', async () => {
    const cases: FetchOverrides[] = [
      { '/budget-requests': { data: { mine: [], pending: [], can_decide: true }, error: null } },
      { '/budget-requests': { data: undefined, error: null } },
      { '/budget-requests': { data: undefined, error: { statusCode: 500 } } },
    ]
    for (const c of cases) {
      vi.unstubAllGlobals()
      const w = await mountPage(payload(MANAGER), c)
      expect(w.find('[data-testid="project-requests-waiting"]').exists()).toBe(false)
      await openManage(w)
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
    await openManage(w)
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
    await openManage(w)
    await w.find('[data-testid="project-manage-drawer-close"]').trigger('click')
    expect(shown(w, 'project-manage-drawer')).toBe(false)
    expect(w.find('[data-testid="project-manage"]').exists()).toBe(true)
  })

  it('an ended project keeps both buttons, behind More', async () => {
    const ended = { project: { id: '9a1e0000-0000-4000-8000-000000000001', code: 'ACME-1', display_name: 'Acme Platform', type: 'billable', wbs_code: null, end_date: '2026-08-05T00:00:00Z', ended: true } }
    // why(invariant): an ended project also mounts the close-out, which reads its own endpoint; keep it loading so it does not read the page payload.
    const closeOutLoading = { '/close-out': { data: null, error: null } }
    const pm = await mountPage(payload({ ...ended, ...MANAGER }), closeOutLoading)
    await openMore(pm)
    expect(pm.find('[data-testid="project-manage-open"]').exists()).toBe(true)
    const member = await mountPage(payload(ended), closeOutLoading)
    expect(member.find('[data-testid="project-request-budget"]').exists()).toBe(false)
    await openMore(member)
    expect(member.find('[data-testid="project-request-budget"]').exists()).toBe(true)
  })

  it('nothing renders the drawer bodies until a button is pressed', async () => {
    const w = await mountPage(payload(MANAGER), twoWaiting)
    expect(w.find('[data-testid="project-manage"]').exists()).toBe(false)
    expect(w.find('[data-testid="budget-request-card"]').exists()).toBe(false)
  })
})

describe('/projects/[code]: the server render reads the member outlook in setup, beside the project read', () => {
  const earlyCall = () => fetchCalls.find((c) => String(c.opts.key ?? '').startsWith('project-outlook-early:'))
  const sample = { sentence: 'On track to land at $900 of $1,000.', agents_linked: 0 }

  const withEarly = (refresh = vi.fn()) => ({
    'key:project-outlook-early': { data: sample, error: null },
    '/outlook': { data: null, error: null, refresh },
  })

  it('starts it before the project read is awaited, with the page window, keyed by project, and the page shows that outlook', async () => {
    const outlookRefresh = vi.fn()
    extraStubs = OUTLOOK_STUB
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
    extraStubs = OUTLOOK_STUB
    const w = await mountPage(payload(), withEarly())
    extraStubs = {}
    reportMonth!.value = '2026-07'
    await flushPromises()
    expect(w.findComponent({ name: 'ProjectOutlook' }).props('state')).toBe('loading')
  })

  it('starts no agent read on the server when the server outlook links agents', async () => {
    const agentsRefresh = vi.fn()
    extraStubs = OUTLOOK_STUB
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

describe('/projects/[code]: the server render reads the assignments card in setup, beside the project read', () => {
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

describe('/projects/[code]: an ended project shows its close-out, not the current month (issue 986)', () => {
  const endedPayload = () => {
    const base = payload()
    return { ...base, window: { ...(base.window as Payload), from: '2026-07-01', to: '2026-07-31', month: '2026-07' }, project: { ...(base.project as Payload), ended: true, end_date: '2026-08-01 00:00:00+00', last_day: '2026-07-31' } }
  }
  const closeOutLoading = { '/close-out': { data: null, error: null } }

  it('hides the month view (untagged sessions, forecast, people, the period, the range control) until the reader asks', async () => {
    const w = await mountPage(endedPayload(), closeOutLoading)
    await openMore(w)
    for (const id of ['project-month-view', 'project-period', 'date-range-control', 'export-csv-button', 'project-outlook', 'untagged-pressure', 'project-people']) {
      expect(w.find(`[data-testid="${id}"]`).exists(), id).toBe(false)
    }
    expect(w.find('[data-testid="project-sub"]').text()).toBe('ACME-1 · billable · ended')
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
    await openMore(w)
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
    await openMore(w)
    expect(w.find('[data-testid="date-range-control"]').attributes('data-bounds')).toBe('2026-01-10..2026-02-28')
  })

  it('shows no figure of the current month while the bounded read is still on its way, only a loading line', async () => {
    const base = payload()
    const w = await mountPage({ ...base, project: { ...(base.project as Payload), ended: true, end_date: '2026-08-01 00:00:00+00', last_day: '2026-07-31' } }, closeOutLoading)
    await w.find('[data-testid="ended-month-toggle"]').trigger('click')
    expect(w.find('[data-testid="project-month-view"]').exists()).toBe(false)
    expect(w.find('[data-testid="untagged-pressure"]').exists()).toBe(false)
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
    await openMore(w)
    expect(w.find('[data-testid="date-range-control"]').attributes('data-bounds')).toBe('')
    expect(w.find('[data-testid="ended-month-toggle"]').exists()).toBe(false)
    expect(w.find('[data-testid="project-month-view"]').exists()).toBe(true)
    expect(w.find('[data-testid="project-people"]').exists()).toBe(true)
  })
})
