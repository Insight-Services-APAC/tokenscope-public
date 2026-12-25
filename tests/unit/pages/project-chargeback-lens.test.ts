// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { defineComponent, ref, type Ref } from 'vue'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { stubServerClock } from '../../helpers/server-clock'
import { fmtUtcDay } from '../../../app/composables/useFormat'
import ProjectPage from '../../../app/pages/projects/[code].vue'
import type {
  MeProjectChargebackResponse,
  ProjectChargeback,
  ProjectChargebackMemberContributors,
  ProjectChargebackScopedContributors,
  ReportsProjectChargebackResponse,
} from '../../../shared/reports/project-chargeback'
import { PROJECT_LENS_COPY } from '../../../shared/usage/lens'

type Payload = Record<string, unknown>

const T1 = '9a1e0000-0000-4000-8000-000000000001'
const T2 = '9a1e0000-0000-4000-8000-000000000002'

const project = {
  id: '9a1e0000-0000-4000-8000-0000000000a1',
  code: 'ACME-1',
  display_name: 'Acme Platform',
  type: 'billable',
  wbs_code: null,
  end_date: null,
  ended: false,
}
const viewer = { role: 'member', access: 'member', budget_allocation_id: null }
const window = {
  from: '2026-08-01',
  to: '2026-08-31',
  is_month: true,
  month: '2026-08',
  days_elapsed: 10,
  days_in_window: 31,
}

const T3 = '9a1e0000-0000-4000-8000-000000000003'
const series = [
  { date: '2026-08-02', cost_usd: '60.00' },
  { date: '2026-08-05', cost_usd: '63.45' },
]
const settling = { vendor: 'anthropic', state: 'estimated', closeRun: false } as const

const memberBlock = (
  contributors: ProjectChargebackMemberContributors = {
    members: [
      { teammate_id: T1, display_name: 'Priya Iyer', email: 'priya@example.com', cost_usd: '80.00' },
      { teammate_id: T2, display_name: 'Ben Ali', email: 'ben@example.com', cost_usd: '30.00' },
      { teammate_id: T3, display_name: null, email: 'kim@example.com', cost_usd: '13.45' },
    ],
    member_count: 3,
  },
): ProjectChargeback<ProjectChargebackMemberContributors> => ({
  total_usd: '123.45',
  series,
  contributors,
  settling,
})

const memberChargeback = (): MeProjectChargebackResponse => ({
  project,
  viewer: { ...viewer, access: 'member' },
  window,
  lane: 'chargeback',
  chargeback: memberBlock(),
})

const memberUsage = (over: Payload = {}): Payload => ({
  project,
  viewer,
  window,
  budget: { window_cost_usd: '400.00', allocation_usd: '1000.00' },
  velocity: { current_week_usd: '10.00', trailing_mean_usd: '1.00', delta_pct: 2, is_flagged: true },
  lane_coverage: {
    otel_usd: '400.00',
    reconciled_usd: '0.00',
    assigned_usd: '0.00',
    assigned_people: 0,
    member_ingest_only_usd: '0.00',
    member_ingest_only_tools: [],
  },
  team: { members: [], assigned: [], assigned_usd: '0.00', assigned_people: 0, member_count: 2 },
  untagged_pressure: { conversations: 2, cost_usd: '20.00', tokens: 0 },
  providerStates: [{ vendor: 'anthropic', state: 'estimated', closeRun: false }],
  coverage: null,
  lane: 'usage',
  ...over,
})

const reportsUsage = (over: Payload = {}): Payload => ({
  project: { id: project.id, code: project.code, display_name: project.display_name },
  admitted_by: 'region-wide',
  scope: { src: null },
  window,
  budget: { window_cost_usd: '400.00', allocation_usd: '0.00' },
  contribution: {
    named: [],
    remainder: { members: 0, label: 'Everyone else', cost_usd: '0.00' },
    assigned: [],
    assigned_usd: '0.00',
    assigned_people: 0,
    rows_total_usd: '400.00',
  },
  meta: { providerStates: [], coverage: null },
  lane: 'usage',
  ...over,
})
const reportsChargeback = (canDrill = false): ReportsProjectChargebackResponse => ({
  project: { id: project.id, code: project.code, display_name: project.display_name },
  admitted_by: 'region-wide',
  scope: { src: null },
  window,
  lane: 'chargeback',
  chargeback: {
    total_usd: '123.45',
    series,
    contributors: {
      named: [{ teammate_id: T1, display_name: 'Priya Iyer', cost_usd: '100.00', is_active: true, can_drill: canDrill }],
      remainder: { members: 4, label: '4 members outside your scope', cost_usd: '23.45' },
      rows_total_usd: '123.45',
    } satisfies ProjectChargebackScopedContributors,
    settling,
  },
})

const STUBS = {
  teleport: true,
  ProjectAssignmentsCard: true,
  UiCard: { template: '<div><slot /></div>' },
  UiBadge: { template: '<span><slot /></span>' },
  UiEyebrow: { template: '<div><slot /></div>' },
  UiEmptyState: { props: ['headline'], template: '<p data-testid="empty-state">{{ headline }}</p>' },
  UiButton: { emits: ['click'], template: '<button @click="$emit(\'click\')"><slot /></button>' },
  NuxtLink: { template: '<a><slot /></a>' },
  DateRangeControl: { template: '<div data-testid="date-range-control" />' },
  ChartsStackedBars: {
    props: ['rows', 'windowDays', 'endDay', 'partialDay'],
    template:
      '<div data-testid="cb-bars" :data-rows="rows.length" :data-end="endDay" :data-days="windowDays" :data-partial="partialDay" />',
  },
  ManagePanel: { template: '<div data-testid="project-manage" />' },
  BudgetRequestCard: { template: '<div data-testid="budget-request-card" />' },
  ExportCsvButton: {
    props: ['endpoint', 'params', 'filename'],
    template: '<a data-testid="csv-export" :data-lane="params.lane" :data-filename="filename" />',
  },
}

const fmtUsd = (v: string | number) => `$${Number(v).toFixed(2)}`
const fmtPct = (v: number) => `${Math.round(v * 100)}%`
const fmtTokens = (v: number) => String(v)
const fmtTimeAgo = () => 'just now'

interface MountOpts {
  member: Payload | MeProjectChargebackResponse | null
  reports?: Payload | ReportsProjectChargebackResponse | null
  outlook?: Payload
  teammateGrant?: 'none' | 'people-scope'
  projectGrant?: 'membership' | 'member-in-scope' | 'region-wide'
  src?: string
  urlLane?: 'usage' | 'chargeback'
}

async function mountPage(opts: MountOpts) {
  const laneRef: Ref<'usage' | 'chargeback'> = ref(opts.urlLane ?? 'usage')
  const queries: Record<string, Record<string, unknown>> = {}
  const readReports = vi.fn()
  vi.stubGlobal('fmtUsd', fmtUsd)
  vi.stubGlobal('fmtPct', fmtPct)
  vi.stubGlobal('fmtTokens', fmtTokens)
  vi.stubGlobal('fmtTimeAgo', fmtTimeAgo)
  vi.stubGlobal('fmtUtcDay', fmtUtcDay)
  vi.stubGlobal('useLazyFetch', () => ({ data: ref(null), error: ref(null), refresh: vi.fn() }))
  // why(invariant): with no observer the lower half of the page counts as seen at once.
  vi.stubGlobal('IntersectionObserver', undefined)
  vi.stubGlobal('useCookie', () => ref(null))
  vi.stubGlobal('useRoute', () => ({ params: { code: 'ACME-1' }, query: {} }))
  vi.stubGlobal('useRouter', () => ({ replace: vi.fn() }))
  vi.stubGlobal('useSession', () => ({ session: ref({ teammateId: T1 }), ensure: async () => {} }))
  vi.stubGlobal('useReportState', () => ({
    month: ref<string | null>(null),
    from: ref<string | null>(null),
    to: ref<string | null>(null),
    src: ref<string | null>(opts.src ?? null),
    lane: ref('usage'),
    patch: vi.fn(),
  }))
  vi.stubGlobal('usePersonalLens', () => laneRef)
  stubServerClock()
  vi.stubGlobal(
    'useFetch',
    (url: string | (() => string), o?: { query?: { value?: Record<string, unknown> } }) => {
      const u = typeof url === 'function' ? url() : url
      if (u === '/api/v1/reports/meta') {
        return { data: ref({ drill: { teammate: opts.teammateGrant ?? 'none', project: opts.projectGrant ?? 'region-wide' } }) }
      }
      const isReports = u.startsWith('/api/v1/reports/project/')
      if (o?.query && !u.endsWith('/outlook') && !u.endsWith('/agents') && !u.endsWith('/work-items')) queries[isReports ? 'reports' : 'member'] = o.query as Record<string, unknown>
      if (opts.outlook && u.endsWith('/outlook')) {
        return { data: ref({ sentence: 'ok', agents_linked: 0, ...opts.outlook }), pending: ref(false), error: ref(null), refresh: vi.fn() }
      }
      if (isReports) {
        return { data: ref(opts.reports ?? null), pending: ref(false), error: ref(null), refresh: u.endsWith('/ACME-1') ? readReports : vi.fn() }
      }
      return {
        data: ref(opts.member),
        pending: ref(false),
        error: ref(opts.member ? null : { statusCode: 404 }),
        refresh: vi.fn(),
      }
    },
  )
  const Parent = defineComponent({
    components: { ProjectPage },
    template: '<Suspense><ProjectPage /></Suspense>',
  })
  const stubs = opts.outlook ? { ...STUBS, ProjectOutlook: { template: '<div data-testid="project-outlook" />' }, ProjectBudgetCard: { template: '<div data-testid="project-outlook" />' }, ProjectHeadingCard: true } : STUBS
  const w = mount(Parent, { global: { stubs, mocks: { fmtUsd, fmtPct, fmtTokens, fmtTimeAgo } } })
  await flushPromises()
  // why(invariant): the people and their sessions are one press away, in a drawer.
  const people = w.find('[data-testid="open-people"]')
  if (people.exists()) await people.trigger('click')
  await flushPromises()
  const queryOf = (k: 'member' | 'reports') => (queries[k] as unknown as { value: Record<string, unknown> }).value
  return { w, laneRef, queryOf, readReports }
}

const openMore = (w: VueWrapper) => w.find('[data-testid="project-more"]').trigger('click')
const captionOf = (w: VueWrapper) => w.find('[data-testid="lane-caption"]').text()
const PROJECT_FRAME = { kind: 'project', from: '2026-06-01', to: '2026-12-31', today: '2026-08-15', since_label: 'since 1 June' }

const MEMBER_USAGE_ONLY = ['project-outlook', 'velocity-flag', 'project-people', 'untagged-pressure']

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('/projects/[code]: the lens toggle', () => {
  it('renders the toggle at member depth, attributed by default, with the project caption beside it', async () => {
    const { w } = await mountPage({ member: memberUsage() })
    await openMore(w)
    expect(w.find('[data-testid="lane-toggle"]').exists()).toBe(true)
    expect(w.find('[data-testid="lane-usage"]').attributes('aria-pressed')).toBe('true')
    expect(captionOf(w)).toContain(PROJECT_LENS_COPY.usage.caption)
  })

  it('a click requests the chargeback lane, and the fetch query carries it', async () => {
    const { w, laneRef, queryOf } = await mountPage({ member: memberUsage() })
    expect(queryOf('member').lane).toBe('usage')
    await openMore(w)
    await w.find('[data-testid="lane-chargeback"]').trigger('click')
    expect(laneRef.value).toBe('chargeback')
    expect(queryOf('member').lane).toBe('chargeback')
  })

  it('renders the lane the SERVER echoed, not the one the URL asked for', async () => {
    const legacy = memberUsage()
    delete legacy.lane
    const { w } = await mountPage({ member: legacy, urlLane: 'chargeback' })
    await openMore(w)
    expect(w.find('[data-testid="lane-usage"]').attributes('aria-pressed')).toBe('true')
    expect(w.find('[data-testid="proj-chargeback"]').exists()).toBe(false)
    expect(w.find('[data-testid="project-people"]').exists()).toBe(true)
  })
})

describe('/projects/[code] member depth, usage lane', () => {
  it('shows the §A cards and no chargeback body', async () => {
    const { w } = await mountPage({ member: memberUsage() })
    for (const id of MEMBER_USAGE_ONLY) expect(w.find(`[data-testid="${id}"]`).exists(), id).toBe(true)
    expect(w.find('[data-testid="proj-chargeback"]').exists()).toBe(false)
  })
})

describe('/projects/[code] member depth, chargeback lane', () => {
  it('shows the total with its settling label, the daily bars and the contributors', async () => {
    const { w } = await mountPage({ member: memberChargeback(), urlLane: 'chargeback' })
    expect(w.find('[data-testid="project-under"]').text()).toContain('Chargeback view')
    await openMore(w)
    expect(w.find('[data-testid="lane-chargeback"]').attributes('aria-pressed')).toBe('true')
    expect(captionOf(w)).toContain('Bill dollars split by what was tagged; untagged spend is on no project.')
    expect(w.find('[data-testid="proj-cb-total"]').text()).toBe('$123.45')
    const chip = w.find('[data-testid="proj-cb-settling-anthropic"]')
    expect(chip.exists()).toBe(true)
    expect(chip.attributes('data-state')).toBe('estimated')
    expect(chip.text()).toContain('Estimated')

    const bars = w.find('[data-testid="cb-bars"]')
    expect(bars.attributes('data-rows')).toBe('2')
    expect(bars.attributes('data-end')).toBe('2026-08-09')
    expect(bars.attributes('data-days')).toBe('9')
    expect(bars.attributes('data-partial')).toBe('2026-08-10')

    const named = w.findAll('[data-testid="proj-cb-contributor"]')
    expect(named.map((r) => r.text())).toEqual(['Priya Iyer$80.00', 'Ben Ali$30.00', 'kim@example.com$13.45'])
    expect(w.find('[data-testid="proj-cb-remainder"]').exists()).toBe(false)
  })

  it('hides every §A-only card, with one line saying why', async () => {
    const { w } = await mountPage({ member: memberChargeback(), urlLane: 'chargeback' })
    for (const id of MEMBER_USAGE_ONLY) expect(w.find(`[data-testid="${id}"]`).exists(), id).toBe(false)
    expect(w.find('[data-testid="proj-cb-hidden-cards"]').text().replace(/\s+/g, ' ')).toBe(
      'The budget, tools, kinds of work and sessions measure attributed usage, not the bill, so they are hidden under chargeback.',
    )
  })

  it('carries the Copilot and untagged notes', async () => {
    const { w } = await mountPage({ member: memberChargeback(), urlLane: 'chargeback' })
    expect(w.find('[data-testid="proj-cb-copilot-note"]').text()).toBe(
      'Copilot is billed per Business Unit, not per project.',
    )
    expect(w.find('[data-testid="proj-cb-untagged-note"]').text()).toBe(
      'Untagged spend is not on any project until someone tags it from their to-do list.',
    )
  })

  it('the CSV export passes the lane through', async () => {
    const { w } = await mountPage({ member: memberChargeback(), urlLane: 'chargeback' })
    const csv = w.find('[data-testid="proj-cb-contributors"] [data-testid="csv-export"]')
    expect(csv.attributes('data-lane')).toBe('chargeback')
    expect(csv.attributes('data-filename')).toBe('tokenscope-project-ACME-1-team-chargeback-2026-08.csv')
    await openMore(w)
    expect(w.findAll('[data-testid="csv-export"]')).toHaveLength(1)
  })

  it('a cou-owner gets the total over member_count, no named rows and no CSV export', async () => {
    const p = memberChargeback()
    p.viewer = { ...viewer, access: 'cou-owner' }
    p.chargeback = memberBlock({ members: [], member_count: 3 })
    const { w } = await mountPage({ member: p, urlLane: 'chargeback' })
    expect(w.find('[data-testid="proj-cb-contributors"]').exists()).toBe(true)
    expect(w.findAll('[data-testid="proj-cb-contributor"]')).toHaveLength(0)
    expect(w.find('[data-testid="proj-cb-remainder"]').text()).toBe('3 teammates$123.45')
    await openMore(w)
    expect(w.find('[data-testid="csv-export"]').exists()).toBe(false)
  })
})

describe('/projects/[code]: budgets do not follow the reporting lens', () => {
  it('a PM gets Manage and its drawer under chargeback, as under usage', async () => {
    for (const urlLane of ['usage', 'chargeback'] as const) {
      const v = { ...viewer, can_manage: true }
      const member = urlLane === 'chargeback' ? { ...memberChargeback(), viewer: v } : memberUsage({ viewer: v })
      const { w } = await mountPage({ member, urlLane })
      await openMore(w)
      expect(w.find('[data-testid="project-request-budget"]').exists(), urlLane).toBe(false)
      await w.find('[data-testid="project-manage-open"]').trigger('click')
      expect(w.find('[data-testid="project-manage-drawer"] [data-testid="project-manage"]').exists(), urlLane).toBe(true)
    }
  })

  it('a member gets Ask for budget and its drawer under chargeback, as under usage', async () => {
    for (const urlLane of ['usage', 'chargeback'] as const) {
      const member = urlLane === 'chargeback' ? memberChargeback() : memberUsage()
      const { w } = await mountPage({ member, urlLane })
      expect(w.findAll('[data-testid="project-request-budget"]'), urlLane).toHaveLength(1)
      expect(w.find('[data-testid="project-manage-open"]').exists(), urlLane).toBe(false)
      await w.find('[data-testid="project-request-budget"]').trigger('click')
      expect(w.find('[data-testid="project-request-drawer"] [data-testid="budget-request-card"]').exists(), urlLane).toBe(true)
    }
  })

  it('a viewer admitted by a reports grant sees neither button', async () => {
    for (const reports of [reportsUsage(), reportsChargeback()]) {
      const { w } = await mountPage({ member: null, reports })
      await openMore(w)
      expect(w.find('[data-testid="print-button"]').exists()).toBe(true)
      expect(w.find('[data-testid="project-manage-open"]').exists()).toBe(false)
      expect(w.find('[data-testid="project-request-budget"]').exists()).toBe(false)
    }
  })
})

describe('/projects/[code] reports depth', () => {
  it('is read only by someone whose report access covers projects; anyone else sees not found', async () => {
    const outside = await mountPage({ member: null, projectGrant: 'membership' })
    expect(outside.w.find('[data-testid="empty-state"]').text()).toBe('Project not found')
    expect(outside.w.find('[data-testid="project-more"]').exists()).toBe(false)
    expect(outside.readReports).not.toHaveBeenCalled()
    for (const projectGrant of ['member-in-scope', 'region-wide'] as const) {
      expect((await mountPage({ member: null, projectGrant })).readReports, projectGrant).toHaveBeenCalled()
    }
  })

  it('usage lane: says it is seen through report access, with the lens toggle and the people, and no chargeback body', async () => {
    const { w } = await mountPage({ member: null, reports: reportsUsage() })
    expect(w.find('[data-testid="project-sub"]').text()).toBe('ACME-1 · You see this through your report access.')
    expect(w.find('[data-testid="lane-toggle"]').exists()).toBe(true)
    expect(w.find('[data-testid="project-reports-contribution"]').exists()).toBe(true)
    expect(w.text()).not.toContain('Finance tab')
    expect(w.find('[data-testid="proj-chargeback"]').exists()).toBe(false)
  })

  const people = (named: Payload[], members: number) => ({
    contribution: {
      named,
      remainder: { members, label: `${members} members outside your scope`, cost_usd: '300.00' },
      assigned: [],
      assigned_usd: '0.00',
      assigned_people: 0,
      rows_total_usd: '400.00',
    },
  })
  const priya = (canDrill: boolean) => ({ teammate_id: T1, display_name: 'Priya Iyer', cost_usd: '100.00', is_active: true, can_drill: canDrill })

  it('usage lane: names only the people the reader may see, and counts the rest', async () => {
    const { w } = await mountPage({ member: null, reports: reportsUsage(people([priya(false)], 4)) })
    expect(w.findAll('[data-testid^="person-9a1e"]').map((x) => x.attributes('data-testid'))).toEqual([`person-${T1}`])
    const rest = w.find('[data-testid="project-reports-remainder"]').text()
    expect(rest).toContain('4 people outside your access')
    expect(rest).toContain('$300.00')
    expect(rest).not.toContain('not who used it')
  })

  it("usage lane: with nobody they may see, it says the access shows the project's spend and not who used it", async () => {
    const { w } = await mountPage({ member: null, reports: reportsUsage(people([], 4)) })
    expect(w.findAll('[data-testid^="person-"]')).toHaveLength(0)
    const rest = w.find('[data-testid="project-reports-remainder"]').text()
    expect(rest).toContain('4 people')
    expect(rest).toContain("Your report access shows the project's spend, not who used it.")
  })

  it('usage lane: an opened person links to all their usage only where the server says can_drill', async () => {
    for (const canDrill of [true, false]) {
      const { w } = await mountPage({
        member: null,
        reports: reportsUsage(people([priya(canDrill)], 0)),
        teammateGrant: 'people-scope',
        src: 'cc:9a1e0000-0000-4000-8000-0000000000c1',
      })
      await w.find(`[data-testid="person-toggle-${T1}"]`).trigger('click')
      expect(w.find('[data-testid="person-lines"]').exists(), String(canDrill)).toBe(true)
      expect(w.find('[data-testid="drill-link"]').exists(), String(canDrill)).toBe(canDrill)
    }
  })

  it('usage lane, unpriced Microsoft month: the note stands under the total, and only then', async () => {
    const note = 'dollars incomplete: no credit price for 2026-03'
    const unpriced = await mountPage({
      member: null,
      reports: reportsUsage({ budget: { window_cost_usd: '400.00', allocation_usd: '1000.00', dollars_incomplete: note } }),
      outlook: { frame: PROJECT_FRAME },
    })
    expect(unpriced.w.find('[data-testid="people-total"]').text()).toContain('$400.00')
    expect(unpriced.w.find('[data-testid="project-reports-incomplete"]').text()).toBe(note)
    const priced = await mountPage({ member: null, reports: reportsUsage(), outlook: { frame: PROJECT_FRAME } })
    expect(priced.w.find('[data-testid="people-total"]').exists()).toBe(true)
    expect(priced.w.find('[data-testid="project-reports-incomplete"]').exists()).toBe(false)
  })

  it('chargeback lane: total, notes and the server-labelled remainder; §A cards hidden', async () => {
    const { w, queryOf } = await mountPage({ member: null, reports: reportsChargeback(), urlLane: 'chargeback' })
    expect(queryOf('reports').lane).toBe('chargeback')
    expect(w.find('[data-testid="lane-chargeback"]').attributes('aria-pressed')).toBe('true')
    expect(w.find('[data-testid="proj-cb-total"]').text()).toBe('$123.45')
    const named = w.findAll('[data-testid="proj-cb-contributor"]')
    expect(named.map((r) => r.text())).toEqual(['Priya Iyer$100.00'])
    expect(named[0]!.find('[data-testid="drill-plain"]').exists()).toBe(true)
    expect(w.find('[data-testid="proj-cb-remainder"]').text()).toBe('4 members outside your scope$23.45')
    expect(w.find('[data-testid="proj-cb-copilot-note"]').exists()).toBe(true)
    expect(w.find('[data-testid="proj-cb-untagged-note"]').exists()).toBe(true)
    for (const id of ['project-outlook', 'project-reports-contribution']) {
      expect(w.find(`[data-testid="${id}"]`).exists(), id).toBe(false)
    }
    expect(w.find('[data-testid="proj-cb-hidden-cards"]').exists()).toBe(true)
  })

  it('chargeback lane: a named row links only where the server says can_drill', async () => {
    const { w } = await mountPage({
      member: null,
      reports: reportsChargeback(true),
      urlLane: 'chargeback',
      teammateGrant: 'people-scope',
      src: 'cc:9a1e0000-0000-4000-8000-0000000000c1',
    })
    const row = w.find('[data-testid="proj-cb-contributor"]')
    expect(row.find('[data-testid="drill-link"]').exists()).toBe(true)
    expect(w.find('[data-testid="proj-cb-remainder"] [data-testid="drill-link"]').exists()).toBe(false)

    const denied = await mountPage({
      member: null,
      reports: reportsChargeback(false),
      urlLane: 'chargeback',
      teammateGrant: 'people-scope',
      src: 'cc:9a1e0000-0000-4000-8000-0000000000c1',
    })
    expect(denied.w.find('[data-testid="proj-cb-contributor"] [data-testid="drill-link"]').exists()).toBe(false)
  })
})
