// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { defineComponent, ref, type Ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { stubServerClock } from '../../helpers/server-clock'
import ProjectPage from '../../../app/pages/projects/[code].vue'

type Payload = Record<string, unknown>

const payload = (over: Payload = {}): Payload => ({
  project: { id: 'p1', code: 'ACME-1', display_name: 'Acme Platform', type: 'billable', wbs_code: null, end_date: null, ended: false },
  viewer: { role: 'member', access: 'member', budget_allocation_id: null, can_manage: true },
  window: { from: '2026-08-01', to: '2026-08-31', is_month: true, month: '2026-08', days_elapsed: 10, days_in_window: 31 },
  budget: { window_cost_usd: '400.00', allocation_usd: '1000.00' },
  velocity: { current_week_usd: '10.00', trailing_mean_usd: '10.00', delta_pct: 0, is_flagged: false },
  series_by_model: [],
  burn: { window_days: 30, from: '2026-07-12', settled_to: '2026-08-09', to: '2026-08-10', series_by_model: [], advisory_cost_usd: '0.00', advisory_basis: 'otel-aggregate-all-identities' },
  mix: { by_model: [], by_activity: [] },
  hero: { active_members: 2, assigned_members: 2, deltas: { basis: 'vs last month', empty_reason: null, spend_pct: null, burn_pct: null, active_members_abs: null, untagged_pct: null } },
  lane_coverage: { otel_usd: '0.00', reconciled_usd: '0.00', assigned_usd: '100.00', assigned_people: 2, member_ingest_only_usd: '0.00', member_ingest_only_tools: [] },
  team: { members: [], assigned: [], assigned_usd: '100.00', assigned_people: 2, member_count: 0, concentration_top2_share: null },
  untagged_pressure: { conversations: 0, cost_usd: '0.00', tokens: 0 },
  page_freshness: { aggregate_minutes_ago: 14 },
  providerStates: [{ vendor: 'anthropic', state: 'estimated', closeRun: false }],
  coverage: null,
  ...over,
})

const STUBS = {
  ProjectAssignmentsCard: true,
  ProjectAgents: true,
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
  ChartsStackedBars: true,
  ProjectOutlook: defineComponent({ name: 'ProjectOutlook', emits: ['changed', 'retry'], props: ['outlook', 'state'], template: '<div data-testid="outlook" />' }),
  BrokenDownBar: { props: ['segments', 'total'], template: '<div data-testid="placed" :data-segments="JSON.stringify(segments)" />' },
  ScopeKpiTile: {
    props: ['label', 'spark', 'sparkPartial', 'note', 'value', 'sub'],
    template: '<div :data-testid="`tile-${label}`" :data-value="value" :data-sub="sub" :data-spark="(spark || []).join(\',\')" :data-spark-partial="String(sparkPartial)" :data-note="note"><slot name="sub-badge" /></div>',
  },
}

const fmtUsd = (v: string | number) => `$${Number(v).toFixed(2)}`

async function mountPage(data: Payload, agentsLinked = 1) {
  stubServerClock('2026-08-10T12:00:00Z')
  const refreshes: Record<string, ReturnType<typeof vi.fn>> = {}
  vi.stubGlobal('fmtUsd', fmtUsd)
  vi.stubGlobal('fmtPct', (v: number) => `${Math.round(v * 100)}%`)
  vi.stubGlobal('fmtTokens', (v: number) => String(v))
  vi.stubGlobal('fmtTimeAgo', () => 'just now')
  vi.stubGlobal('useRoute', () => ({ params: { code: 'ACME-1' }, query: {} }))
  vi.stubGlobal('useRouter', () => ({ replace: vi.fn() }))
  vi.stubGlobal('useSession', () => ({ session: ref({ teammateId: 't1' }), ensure: async () => {} }))
  vi.stubGlobal('useReportState', () => ({ month: ref(null), from: ref(null), to: ref(null), src: ref(null), patch: vi.fn() }))
  vi.stubGlobal('usePersonalLens', () => ref<'usage' | 'chargeback'>('usage'))
  vi.stubGlobal('useFetch', (url: string | (() => string)) => {
    const u = typeof url === 'function' ? url() : url
    const key = u.endsWith('/outlook') ? 'outlook' : u.endsWith('/agents') ? 'agents' : u.endsWith('/work-items') ? 'workItems' : u.endsWith('/spend-lines') ? 'spendLines' : u.includes('budget-requests') ? 'requests' : u.startsWith('/api/v1/me/projects/') ? 'project' : 'other'
    const data$: Ref<unknown> =
      key === 'project' ? ref(data)
      : key === 'outlook' ? ref({ sentence: 'ok', agents_linked: agentsLinked })
      : key === 'agents' ? ref({ agents: [] })
      : ref(null)
    refreshes[key] = vi.fn()
    return { data: data$, pending: ref(false), error: ref(null), refresh: refreshes[key] }
  })
  const Parent = defineComponent({ components: { ProjectPage }, template: '<Suspense><ProjectPage /></Suspense>' })
  const w = mount(Parent, { global: { stubs: STUBS, mocks: { fmtUsd } } })
  await flushPromises()
  return { w, refreshes }
}

afterEach(() => vi.unstubAllGlobals())

const agentBlock = (over: Payload = {}) => ({
  cost_usd: '60.00',
  daily: [{ day: '2026-08-03', cost_usd: '30.00' }, { day: '2026-08-04', cost_usd: '30.00' }],
  still_filling: [],
  filling_estimate_usd: '0.00',
  ...over,
})

describe('the placement bar with agent run cost', () => {
  it('gives the agents their own segment and takes them out of what the people placed', async () => {
    const { w } = await mountPage(payload({ budget: { window_cost_usd: '400.00', allocation_usd: '1000.00', agent_cost_usd: '60.00' }, agent: agentBlock() }))
    const segs = JSON.parse(w.find('[data-testid="placed"]').attributes('data-segments')!)
    expect(segs.map((s: { key: string; usd: number }) => [s.key, s.usd])).toEqual([['own', 240], ['assigned', 100], ['agents', 60]])
    expect(segs[2].label).toBe("Agents' run cost")
  })

  it('a $20 agent credit draws no agent segment and the segments still foot to the total', async () => {
    const { w } = await mountPage(payload({ budget: { window_cost_usd: '400.00', allocation_usd: '1000.00', agent_cost_usd: '-20.00' }, agent: agentBlock({ cost_usd: '-20.00' }) }))
    const segs = JSON.parse(w.find('[data-testid="placed"]').attributes('data-segments')!)
    expect(segs.map((s: { key: string; usd: number }) => [s.key, s.usd])).toEqual([['own', 300], ['assigned', 100]])
  })

  it('draws the two segments it always did when no agent cost is present', async () => {
    const { w } = await mountPage(payload())
    const segs = JSON.parse(w.find('[data-testid="placed"]').attributes('data-segments')!)
    expect(segs.map((s: { key: string; usd: number }) => [s.key, s.usd])).toEqual([['own', 300], ['assigned', 100]])
  })
})

describe('the spend and burn sparklines with agent run cost', () => {
  it('draws an agent-only project as its real line, not a flat zero', async () => {
    const { w } = await mountPage(payload({ budget: { window_cost_usd: '60.00', allocation_usd: '1000.00', agent_cost_usd: '60.00' }, agent: agentBlock() }))
    const tile = w.find('[data-testid="tile-spend-vs-budget"]')
    expect(tile.attributes('data-spark')).toBe('0,0,30,30,0,0,0,0,0')
    expect(tile.attributes('data-spark-partial')).toBe('false')
  })

  it('draws still-filling agent days as the one partial point, not as a dip', async () => {
    const { w } = await mountPage(payload({
      agent: agentBlock({ daily: [{ day: '2026-08-07', cost_usd: '30.00' }, { day: '2026-08-08', cost_usd: '3.00' }], still_filling: ['2026-08-08', '2026-08-09'] }),
    }))
    const tile = w.find('[data-testid="tile-spend-vs-budget"]')
    expect(tile.attributes('data-spark')).toBe('0,0,0,0,0,0,30,3')
    expect(tile.attributes('data-spark-partial')).toBe('true')
  })
})

describe('the pace badge with agent days still filling', () => {
  const spend = (agent: Payload) => payload({ budget: { window_cost_usd: '80.00', allocation_usd: '280.00', agent_cost_usd: '80.00' }, agent })
  it('counts the filling days at the outlook estimate: $80 spent, $20 estimate, $280 budget', async () => {
    const without = await mountPage(spend(agentBlock({ cost_usd: '80.00', filling_estimate_usd: '0.00' })))
    expect(without.w.find('[data-testid="proj-pace-pill"]').text()).toBe('Warning')
    const { w } = await mountPage(spend(agentBlock({ cost_usd: '80.00', still_filling: ['2026-08-09', '2026-08-10'], filling_estimate_usd: '20.00' })))
    expect(w.find('[data-testid="proj-pace-pill"]').text()).toBe('On pace to exceed')
  })
})

describe('a budget change with agents linked', () => {
  it('reads the agents section again; without agents it does not', async () => {
    const a = await mountPage(payload(), 1)
    a.refreshes.agents!.mockClear()
    a.w.findComponent({ name: 'ProjectOutlook' }).vm.$emit('changed')
    await flushPromises()
    expect(a.refreshes.agents).toHaveBeenCalledTimes(1)
    expect(a.refreshes.project).toHaveBeenCalled()
    const b = await mountPage(payload(), 0)
    b.w.findComponent({ name: 'ProjectOutlook' }).vm.$emit('changed')
    await flushPromises()
    expect(b.refreshes.agents).not.toHaveBeenCalled()
  })
})

describe('the budget figure when the project total leaves out unpriced usage', () => {
  const tileOf = (w: Awaited<ReturnType<typeof mountPage>>['w']) =>
    w.findAll('[data-sub]').find((x) => x.attributes('data-sub')!.includes('of $1000.00') || x.attributes('data-sub')!.includes('of $1,000.00'))!

  it('reads "at least" for the amount and the share', async () => {
    const { w } = await mountPage(payload({ budget: { window_cost_usd: '406.00', allocation_usd: '1000.00', lower_bound: true } }))
    expect(tileOf(w).attributes('data-value')).toBe('at least $406.00')
    expect(tileOf(w).attributes('data-sub')).toMatch(/^at least 40% of /)
  })

  it('stays firm without the flag', async () => {
    const { w } = await mountPage(payload())
    expect(tileOf(w).attributes('data-value')).toBe('$400.00')
    expect(tileOf(w).attributes('data-sub')).toMatch(/^40% of /)
  })
})
