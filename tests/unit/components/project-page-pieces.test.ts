// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { ref } from 'vue'
import ProjectHeader from '../../../app/components/projects/page/ProjectHeader.vue'
import ProjectLookAfter from '../../../app/components/projects/page/ProjectLookAfter.vue'
import ProjectBreakdown from '../../../app/components/projects/page/ProjectBreakdown.vue'
import { cubeForMe } from '../../../app/components/projects/page/breakdown'
import { goingFromCube, outlookState } from '../../../app/components/projects/page/model'
import { useProjectView } from '../../../app/composables/useProjectView'
import type { SpendCube } from '../../../shared/schemas/my-month'
import type { ProjectOutlookResponse } from '../../../shared/schemas/project-outlook'

const ME = '9a1e0000-0000-4000-8000-000000000101'
const BEN = '9a1e0000-0000-4000-8000-000000000102'
const stubs = { NuxtLink: { props: ['to'], template: '<a><slot /></a>' }, InfoDot: true, UseInRepo: true, teleport: true }
afterEach(() => vi.unstubAllGlobals())

describe('the heading says who I am to the project', () => {
  const role = (over: Record<string, unknown>) =>
    mount(ProjectHeader, {
      props: { name: 'Atlas', period: null, sub: 'ATL', role: 'member', access: 'member', managerName: 'Sam Lee', standing: null, rising: false, ...over },
      global: { stubs },
    }).find('[data-testid="project-role"]').text()

  it.each([
    ['manager', { role: 'manager' }, 'I manage this project'],
    ['member', {}, 'Managed by Sam Lee'],
    ['member of a project with no manager', { managerName: null }, 'I am a member'],
    ['Business Unit owner', { access: 'cou-owner', managerName: null }, 'I see this through my Business Unit'],
    ['admin', { access: 'admin', managerName: null }, 'I see this as an admin'],
  ])('%s', (_who, over, words) => {
    expect(role(over)).toBe(words)
  })
})

const project = (over: Record<string, unknown> = {}) => ({
  project: { id: '9a1e0000-0000-4000-8000-000000000001', code: 'ATL', display_name: 'Atlas', ended: false, last_day: null },
  viewer: { role: 'member', access: 'member' },
  team: { member_count: 2, members: [], others: null },
  untagged_pressure: { conversations: 0, cost_usd: '0.00' },
  window: { is_month: true },
  lane_coverage: { member_ingest_only_usd: '0.00' },
  copilot_surfaces: null,
  m365_sessions: undefined,
  ...over,
})

describe('“Look after this project” offers only what the viewer may do', () => {
  it('shows people, budget, end date and the repo first, and the rest behind More', async () => {
    const w = mount(ProjectLookAfter, { props: { data: project(), budgetUsd: 100, parts: [], canManage: true, canAsk: false, askLabel: 'Ask for budget', noTickets: false } as never, global: { stubs } })
    for (const id of ['look-people', 'look-budget', 'look-end', 'look-repo']) expect(w.find(`[data-testid="${id}"]`).exists(), id).toBe(true)
    expect(w.find('[data-testid="look-statement"]').exists()).toBe(false)
    await w.get('[data-testid="look-more"]').trigger('click')
    expect(w.find('[data-testid="look-statement"]').exists()).toBe(true)
  })

  const rows = async (props: Record<string, unknown>, data = project()) => {
    const w = mount(ProjectLookAfter, {
      props: { data, budgetUsd: 100, parts: [], canManage: false, canAsk: false, askLabel: 'Ask for budget', noTickets: false, ...props } as never,
      global: { stubs },
    })
    const more = w.find('[data-testid="look-more"]')
    if (more.exists()) await more.trigger('click')
    return w.findAll('[data-testid^="look-"]').map((n) => n.attributes('data-testid')!)
  }
  const MANAGER_ONLY = ['look-budget-change', 'look-repositories', 'look-statement']

  it('a manager changes things; a member asks', async () => {
    expect(await rows({ canManage: true })).toEqual(expect.arrayContaining(MANAGER_ONLY))
    const member = await rows({ canAsk: true })
    for (const id of MANAGER_ONLY) expect(member).not.toContain(id)
    expect(member).toContain('look-budget-ask')
  })

  it('a Business Unit owner or an admin who cannot manage gets no action and no repo command', async () => {
    for (const access of ['cou-owner', 'admin']) {
      const r = await rows({}, project({ viewer: { role: 'member', access } }))
      for (const id of [...MANAGER_ONLY, 'look-budget-ask', 'look-repo']) expect(r).not.toContain(id)
    }
  })

  it('shows the ticket, untagged and no-project rows only when they apply', async () => {
    expect(await rows({})).not.toEqual(expect.arrayContaining(['look-tickets']))
    const r = await rows({ noTickets: true }, project({ untagged_pressure: { conversations: 1, cost_usd: '2.00' }, lane_coverage: { member_ingest_only_usd: '3.00' } }))
    expect(r).toEqual(expect.arrayContaining(['look-tickets', 'look-untagged', 'look-no-project']))
  })
})

const cube: SpendCube = {
  axis: 'day',
  points: ['2026-08-01', '2026-08-02', '2026-08-03'],
  partial: '2026-08-03',
  projects: [],
  tools: [{ key: 'claude-code', label: 'Claude' }],
  models: [{ key: 'm', label: 'M' }],
  kinds: [],
  people: [{ key: ME, label: 'Priya Iyer' }, { key: BEN, label: 'Ben Ali' }],
  cells: [[0, -1, 0, 0, -1, 0, 10], [1, -1, 0, 0, -1, 1, 30], [2, -1, 0, 0, -1, -1, 5]],
  unpriced_tools: [],
}

describe('the three lists from the cube', () => {
  it('calls the viewer Me and adds no name', () => {
    expect(cubeForMe(cube, ME).people.map((p) => p.label)).toEqual(['Me', 'Ben Ali'])
  })
  it('leaves the day still filling out of how it is going', () => {
    const going = Object.fromEntries(goingFromCube(cube).map((g) => [g.label, g.value]))
    expect(going['Last 7 days']).toBe(40)
    expect(going['Biggest day']).toBe(30)
  })
  it('marks sums as at least and names no biggest or usual day when some usage has no price', () => {
    const going = goingFromCube({ ...cube, unpriced_tools: [0] })
    expect(going).toEqual([{ label: 'Last 7 days', value: 40, atLeast: true }])
  })

  const outlook = {
    cube,
    frame: { kind: 'month', from: '2026-08-01', to: '2026-08-31', since_label: 'this month' },
    by_tool: [],
    by_kind: [],
    parts: [{ part: 'run', label: 'Agent run cost', cost_usd: '7.00' }],
  } as unknown as ProjectOutlookResponse
  const draw = (o: ProjectOutlookResponse | null) => {
    vi.stubGlobal('useFetch', () => ({ data: ref(null), error: ref(null), refresh: vi.fn() }))
    return mount(ProjectBreakdown, {
      props: { data: project() as never, outlook: o, state: 'ready', me: ME, base: '/x', windowParams: {}, askWindow: {}, periodWord: 'August', peopleTitle: '2 people', listTotals: false },
      global: { stubs },
    })
  }

  it('shows nameless spend as one Other people row, and agent run cost as its own line under each list', () => {
    const w = draw(outlook)
    expect(w.find('[data-testid="explorer-person"]').text()).toContain('Other people')
    for (const list of ['person', 'tool', 'kind']) expect(w.find(`[data-testid="outlook-${list}-agent-run"]`).text()).toContain('$7')
  })

  it('puts Copilot’s places under the GitHub Copilot row', () => {
    const copilot = { ...cube, tools: [{ key: 'github-copilot', label: 'GitHub Copilot' }] }
    vi.stubGlobal('useFetch', () => ({ data: ref(null), error: ref(null), refresh: vi.fn() }))
    const w = mount(ProjectBreakdown, {
      props: { data: project({ copilot_surfaces: [{ surface: 'review', label: 'Code review', cost_usd: '3.00' }] }) as never, outlook: { ...outlook, cube: copilot } as never, state: 'ready', me: ME, base: '/x', windowParams: {}, askWindow: {}, periodWord: 'August', peopleTitle: '2 people', listTotals: false },
      global: { stubs },
    })
    const tools = w.get('[data-testid="explorer-tool"] ul[aria-label]')
    expect(tools.find('li [data-testid="copilot-surface-review"]').text()).toContain('Code review')
    expect(w.findAll('[data-testid="copilot-surfaces"]')).toHaveLength(1)
  })

  const lists = (data: unknown, c: SpendCube) => {
    vi.stubGlobal('useFetch', () => ({ data: ref(null), error: ref(null), refresh: vi.fn() }))
    return mount(ProjectBreakdown, {
      props: { data: data as never, outlook: { ...outlook, parts: undefined, cube: c } as never, state: 'ready', me: ME, base: '/x', windowParams: {}, askWindow: {}, periodWord: 'August', peopleTitle: '40 people', listTotals: false },
      global: { stubs },
    })
  }

  it('keeps Me in the list among 40 people, and counts the rest', () => {
    const people = Array.from({ length: 40 }, (_, i) => ({ key: i === 39 ? ME : `9a1e0000-0000-4000-8000-0000000002${String(i).padStart(2, '0')}`, label: `Person ${i}` }))
    const cells = people.map((_, i) => [0, -1, 0, 0, -1, i, 100 - i] as SpendCube['cells'][number])
    const text = lists(project(), { ...cube, people, cells }).get('[data-testid="explorer-person"]').text()
    expect(text).toContain('Me')
    // why(invariant): six largest and Me are shown, so 33 are folded: people 6 to 38.
    expect(text).toContain(`33 more, $${Array.from({ length: 33 }, (_, i) => 100 - (i + 6)).reduce((a, v) => a + v, 0).toLocaleString('en-US')}`)
  })

  it('states Copilot’s places in whole dollars that add up to the tool’s rounded amount', () => {
    const surfaces = ['a', 'b', 'c'].map((surface) => ({ surface, label: surface, cost_usd: '10.40' }))
    const copilot = { ...cube, tools: [{ key: 'github-copilot', label: 'GitHub Copilot' }], cells: [[0, -1, 0, 0, -1, 0, 31.2]] as SpendCube['cells'] }
    const w = lists(project({ copilot_surfaces: surfaces }), copilot)
    const shown = surfaces.map((s) => w.get(`[data-testid="copilot-surface-${s.surface}"]`).text().replace(s.surface, ''))
    expect(shown).toEqual(['$11', '$10', '$10'])
  })

  it('says the number of people and how the budget is divided, to a manager only', () => {
    const look = (parts: string[], canManage = true) =>
      mount(ProjectLookAfter, {
        props: { data: project({ window: { is_month: true }, team: { member_count: 6, members: [] } }) as never, budgetUsd: 3600, parts: parts.map((part_usd) => ({ part_usd })), canManage, canAsk: false, askLabel: '', noTickets: false },
        global: { stubs },
      })
    expect(look(['600.00', '600.00']).get('[data-testid="look-people"]').text()).toContain('6 people')
    expect(look(['600.00', '600.00']).get('[data-testid="look-budget"]').text()).toContain('$3,600 a month, split evenly')
    expect(look(['900.00', '600.00']).get('[data-testid="look-budget"]').text()).toContain('split by person')
    expect(look(['600.00']).get('[data-testid="look-budget"]').text()).not.toContain('split')
    expect(look(['900.00', '600.00'], false).get('[data-testid="look-budget"]').text()).not.toContain('split')
  })

  it('names no head count where the list covers more than the page’s month', () => {
    vi.stubGlobal('useFetch', () => ({ data: ref(null), error: ref(null), refresh: vi.fn() }))
    const title = (frame: Record<string, unknown>) =>
      draw({ ...outlook, frame } as unknown as ProjectOutlookResponse).get('[data-testid="explorer-person"] h2').text()
    expect(title({ kind: 'month', since_label: 'this month' })).toBe('Who used it, 2 people')
    expect(title({ kind: 'project', since_label: 'since Oct 10, 2026' })).toBe('Who used it, since Oct 10, 2026')
  })

  it('falls back to the page’s own lists when there is no cube', () => {
    const w = draw({ ...outlook, cube: undefined } as unknown as ProjectOutlookResponse)
    expect(w.find('[data-testid="explorer-person"]').text()).toContain('No spend in this period yet.')
  })
})

describe('the standing on the project page', () => {
  const o = (over: Record<string, unknown>) =>
    outlookState({ project: { ended: false }, used_usd: '60', budget_usd: '100', forecast_end_usd: '80', ...over } as unknown as ProjectOutlookResponse)
  it('reads the server’s month end, and states no status for a floor', () => {
    expect(o({ forecast_end_usd: '150' }).state).toBe('heading-over')
    expect(o({ used_usd: '150' }).state).toBe('over')
    expect(o({ lower_bound: true }).label).toBe('Incomplete')
    expect(o({ budget_usd: null }).label).toBe('No budget')
  })
})

describe('useProjectView', () => {
  const view = (cookie: string | null, count: number) => {
    const c = ref(cookie)
    vi.stubGlobal('useCookie', () => c)
    return { v: useProjectView('projects', () => count), c }
  }
  it('is cards up to six and rows beyond until the reader chooses, then keeps the choice', () => {
    expect(view(null, 6).v.value).toBe('details')
    expect(view(null, 7).v.value).toBe('summary')
    expect(view('details', 20).v.value).toBe('details')
    const { v, c } = view(null, 2)
    v.value = 'summary'
    expect(c.value).toBe('summary')
  })
})
