// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { defineComponent, ref, type Ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { stubServerClock } from '../../helpers/server-clock'
import { fmtUtcDay } from '../../../app/composables/useFormat'
import ProjectPage from '../../../app/pages/projects/[code].vue'

type Payload = Record<string, unknown>

const payload = (over: Payload = {}): Payload => ({
  project: { id: '9a1e0000-0000-4000-8000-000000000001', code: 'ACME-1', display_name: 'Acme Platform', type: 'billable', wbs_code: null, end_date: null, ended: false },
  viewer: { role: 'member', access: 'cou-owner', budget_allocation_id: null, can_manage: true },
  window: { from: '2026-08-01', to: '2026-08-31', is_month: true, month: '2026-08', days_elapsed: 10, days_in_window: 31 },
  budget: { window_cost_usd: '400.00', allocation_usd: '1000.00' },
  velocity: { current_week_usd: '10.00', trailing_mean_usd: '10.00', delta_pct: 0, is_flagged: false },
  lane_coverage: { otel_usd: '0.00', reconciled_usd: '0.00', assigned_usd: '100.00', assigned_people: 2, member_ingest_only_usd: '0.00', member_ingest_only_tools: [] },
  team: { members: [], assigned: [], assigned_usd: '100.00', assigned_people: 2, member_count: 3, others: { cost_usd: '300.00' } },
  untagged_pressure: { conversations: 0, cost_usd: '0.00', tokens: 0 },
  providerStates: [{ vendor: 'anthropic', state: 'estimated', closeRun: false }],
  coverage: null,
  ...over,
})

const STUBS = {
  teleport: true,
  ProjectAssignmentsCard: true,
  ProjectAgents: true,
  UiCard: { template: '<div><slot /></div>' },
  UiBadge: { template: '<span><slot /></span>' },
  UiButton: { template: '<button><slot /></button>' },
  UiEmptyState: true,
  InfoDot: true,
  NuxtLink: { props: ['to'], template: '<a><slot /></a>' },
  CcHeaderNotes: true,
  ProjectHeadingCard: true,
  ProjectGoingCard: true,
  ProjectBudgetCard: defineComponent({ name: 'ProjectBudgetCard', emits: ['retry', 'budget'], props: ['outlook', 'state'], template: '<div data-testid="outlook" />' }),
}

const fmtUsd = (v: string | number) => `$${Number(v).toFixed(2)}`
const PROJECT_FRAME = { kind: 'project', from: '2026-06-01', to: '2026-12-31', today: '2026-08-10', since_label: 'since 1 June' }

async function mountPage(data: Payload, outlook: Payload = {}) {
  stubServerClock('2026-08-10T12:00:00Z')
  const refreshes: Record<string, ReturnType<typeof vi.fn>> = {}
  vi.stubGlobal('fmtUsd', fmtUsd)
  vi.stubGlobal('fmtPct', (v: number) => `${Math.round(v * 100)}%`)
  vi.stubGlobal('fmtTokens', (v: number) => String(v))
  vi.stubGlobal('fmtTimeAgo', () => 'just now')
  vi.stubGlobal('fmtUtcDay', fmtUtcDay)
  // why(invariant): with no observer the lower half of the page counts as seen at once.
  vi.stubGlobal('IntersectionObserver', undefined)
  vi.stubGlobal('useCookie', () => ref(null))
  vi.stubGlobal('useRoute', () => ({ params: { code: 'ACME-1' }, query: {} }))
  vi.stubGlobal('useRouter', () => ({ replace: vi.fn() }))
  vi.stubGlobal('useSession', () => ({ session: ref({ teammateId: '9a1e0000-0000-4000-8000-000000000101' }), ensure: async () => {} }))
  vi.stubGlobal('useReportState', () => ({ month: ref(null), from: ref(null), to: ref(null), src: ref(null), patch: vi.fn() }))
  vi.stubGlobal('usePersonalLens', () => ref<'usage' | 'chargeback'>('usage'))
  vi.stubGlobal('useFetch', (url: string | (() => string)) => {
    const u = typeof url === 'function' ? url() : url
    const key = u.endsWith('/outlook') ? 'outlook' : u.endsWith('/agents') ? 'agents' : u.includes('budget-requests') ? 'requests' : u === '/api/v1/me/projects/ACME-1' ? 'project' : 'other'
    const data$: Ref<unknown> =
      key === 'project' ? ref(data)
      : key === 'outlook' ? ref({ sentence: 'ok', agents_linked: 1, by_tool: [], by_kind: [], frame: { kind: 'month', from: '2026-08-01', to: '2026-08-31', today: '2026-08-10', since_label: 'this month' }, ...outlook })
      : key === 'agents' ? ref({ agents: [] })
      : ref(null)
    refreshes[key] = vi.fn()
    return { data: data$, pending: ref(false), error: ref(null), refresh: refreshes[key] }
  })
  const Parent = defineComponent({ components: { ProjectPage }, template: '<Suspense><ProjectPage /></Suspense>' })
  const w = mount(Parent, { global: { stubs: STUBS, mocks: { fmtUsd } } })
  await flushPromises()
  // why(invariant): the people and their sessions are one press away, in a drawer.
  const people = w.find('[data-testid="open-people"]')
  if (people.exists()) await people.trigger('click')
  await flushPromises()
  return { w, refreshes }
}

afterEach(() => vi.unstubAllGlobals())

const budget = (over: Payload = {}) => ({ budget: { window_cost_usd: '400.00', allocation_usd: '1000.00', ...over } })

describe("the agents' run cost among the people", () => {
  it('has its own line beside what the people used', async () => {
    const { w } = await mountPage(payload({ ...budget({ agent_cost_usd: '60.00' }), team: { ...(payload().team as Payload), others: { cost_usd: '240.00' } } }))
    const line = w.find('[data-testid="people-agents"]').text()
    expect(line).toContain("Agents' run cost")
    expect(line).toContain('$60.00')
    expect(w.find('[data-testid="team-owner-aggregate-note"]').text()).toContain('$240.00')
  })

  it('a $20 agent credit draws no agents line', async () => {
    const { w } = await mountPage(payload(budget({ agent_cost_usd: '-20.00' })))
    expect(w.find('[data-testid="people-agents"]').exists()).toBe(false)
    expect(w.find('[data-testid="team-owner-aggregate-note"]').text()).toContain('$300.00')
  })

  it('draws no agents line when the project has no agent cost', async () => {
    const { w } = await mountPage(payload())
    expect(w.find('[data-testid="people-agents"]').exists()).toBe(false)
    expect(w.find('[data-testid="team-owner-aggregate-note"]').text()).toContain('$300.00')
  })
})

describe('a budget change with agents linked', () => {
  it('reads the agents section again; without agents it does not', async () => {
    const a = await mountPage(payload())
    a.refreshes.agents!.mockClear()
    a.w.findComponent({ name: 'ProjectMemberBody' }).vm.$emit('changed')
    await flushPromises()
    expect(a.refreshes.agents).toHaveBeenCalledTimes(1)
    expect(a.refreshes.project).toHaveBeenCalled()
    const b = await mountPage(payload(), { agents_linked: 0 })
    b.w.findComponent({ name: 'ProjectMemberBody' }).vm.$emit('changed')
    await flushPromises()
    expect(b.refreshes.agents).not.toHaveBeenCalled()
  })
})

describe("the people's total when it leaves out unpriced usage", () => {
  const totalOf = async (over: Payload) => (await mountPage(payload(budget(over)), { frame: PROJECT_FRAME })).w.find('[data-testid="people-total"]').text()

  it('reads "at least"', async () => {
    expect(await totalOf({ window_cost_usd: '406.00', lower_bound: true })).toContain('at least $406.00')
  })

  it('reads Unknown, never $0.00, when nothing in it has a price', async () => {
    const text = await totalOf({ window_cost_usd: '0.00', lower_bound: true })
    expect(text).toContain('Unknown')
    expect(text).not.toContain('$')
  })

  it.each([{ dollars_incomplete: 'agent cost not delivered' }, { agent_incomplete: true }])('reads "at least" for every kind of gap: %o', async (gap) => {
    expect(await totalOf(gap)).toContain('at least $400.00')
  })

  it("the agents' line is a floor only when agent costs are missing", async () => {
    const agents = async (over: Payload) => (await mountPage(payload(budget({ agent_cost_usd: '60.00', ...over })))).w.find('[data-testid="people-agents"]').text()
    expect(await agents({ agent_incomplete: true })).toContain('at least $60.00')
    expect(await agents({ lower_bound: true })).not.toContain('at least')
    expect(await agents({ agent_cost_usd: '0.00', agent_incomplete: true })).toContain('Unknown')
  })

  it('stays firm without the flag', async () => {
    const text = await totalOf({})
    expect(text).toContain('$400.00')
    expect(text).not.toContain('at least')
  })
})
