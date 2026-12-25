// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ref, type Ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import Connect, { type ConnectDevice } from '../../../app/components/home/Connect.vue'
import ByTool from '../../../app/components/home/ByTool.vue'
import Projects from '../../../app/components/home/Projects.vue'
import Suggestions from '../../../app/components/home/Suggestions.vue'
import { monthEnd, projectViews } from '../../../app/components/home/project-views'
import { pickSuggestions, type SuggestionFacts } from '../../../app/components/home/pick-suggestions'
import { useSortMyWork } from '../../../app/composables/useSortMyWork'
import { forecastEnd } from '../../../shared/projects/forecast'
import { monthOf, partOf, type CellSpec } from '../../helpers/home-month'

vi.mock('../../../app/components/connect/ConnectClientDialog.vue', () => ({
  default: { props: ['kind'], template: '<div data-testid="guide" :data-kind="kind" />' },
}))
afterEach(() => vi.unstubAllGlobals())

const LINK = { props: ['to'], template: '<a :href="to"><slot /></a>' }
const global = { stubs: { NuxtLink: LINK, Icon: true, Teleport: true }, components: { NuxtLink: LINK } }

function stubState() {
  const states = new Map<string, Ref<unknown>>()
  vi.stubGlobal('useState', (k: string, init?: () => unknown) => states.get(k) ?? states.set(k, ref(init?.())).get(k)!)
}

describe('Home: the connect buttons', () => {
  const show = (devices: ConnectDevice[] | null, large = false, enabledClients: string[] | null = null) => {
    vi.stubGlobal('useFetch', () => ({ data: ref(enabledClients && { enabledClients }), error: ref(null) }))
    return mount(Connect, { props: { devices, large }, global })
  }
  const states = (w: ReturnType<typeof show>) => w.findAll('[data-state]').map((b) => `${b.attributes('data-testid')}:${b.attributes('data-state')}`)

  it('shows connected, stopped and not connected, and links the first two to the devices', () => {
    const w = show([
      { tool: 'claude-code', state: 'sending', lastDay: '2026-11-09' },
      { tool: 'copilot-cli', state: 'cannot-send', lastDay: '2026-11-01' },
    ])
    expect(states(w)).toEqual(['connect-claude-code:connected', 'connect-copilot-cli:stopped', 'connect-codex:not-connected'])
    expect(w.get('a[data-testid="connect-claude-code"]').attributes('href')).toBe('/account#your-devices')
    expect(w.get('a[data-testid="connect-copilot-cli"]').attributes('href')).toBe('/account#your-devices')
    expect(w.text()).toContain('Fix Copilot')
    expect(w.text()).toContain('Connect Codex')
  })

  it('opens the guide of a tool that is not connected', async () => {
    const w = show([])
    await w.get('[data-testid="connect-codex"]').trigger('click')
    expect(w.get('[data-testid="guide"]').attributes('data-kind')).toBe('codex')
  })

  it('offers only the tools this deployment enables, and every way in on a first day', async () => {
    expect(states(show([], false, ['codex']))).toEqual(['connect-codex:not-connected'])
    const w = show([], true)
    expect(states(w).map((s) => s.split(':')[0])).toEqual(['connect-claude-cli', 'connect-claude-desktop', 'connect-copilot-cli', 'connect-codex'])
    await w.get('[data-testid="connect-claude-desktop"]').trigger('click')
    expect(w.get('[data-testid="guide"]').attributes('data-kind')).toBe('claude-desktop')
  })

  it('claims nothing about a tool while the devices are not known', () => {
    expect(states(show(null)).every((s) => s.endsWith(':unknown'))).toBe(true)
  })
})

const PACE = { month: '2026-11', daysElapsed: 14, daysInMonth: 30 }

describe('the suggestions', () => {
  const views = (...parts: ReturnType<typeof partOf>[]) =>
    projectViews(parts, monthOf(parts.map((p) => ({ project: p.code, usd: Number(p.used_usd) }))).cube, PACE)
  const facts = (over: Partial<SuggestionFacts> = {}): SuggestionFacts => ({ projects: [], noProject: null, overAllowance: null, stopped: [], noKindUsd: 0, waiting: 0, ...over })
  it('puts being over the allowance in the no project place, and follows the server steps', () => {
    const one = (steps: NonNullable<SuggestionFacts['overAllowance']>['steps'], atLeast = false) =>
      pickSuggestions(facts({ noProject: { usd: 38, sessions: 4 }, overAllowance: { openUsd: 107, allowanceUsd: 100, atLeast, steps } }))
    expect(one(['default-project', 'tag-items'])).toEqual([
      { key: 'no-project', title: '$107 is on no project, $7.00 over my allowance', action: 'Sort it', sort: 'project' },
    ])
    expect(one(['ask-assignment'])[0]).toMatchObject({ action: 'My projects', to: '/projects', detail: "Ask a project's manager to assign my usage" })
    expect(one(['ask-to-be-added'], true)[0]!.title).toMatch(/^At least \$107 /)
  })

  const all = {
    projects: views(partOf('a', 'Alpha', 120, 100)),
    noProject: { usd: 38, sessions: 4 },
    stopped: [{ tool: 'Claude Code', device: 'laptop', lastDay: '2026-11-05' }],
    noKindUsd: 171,
    waiting: 1,
  }

  it('takes at most three, in order: over my part, no project, stopped tool, no kind, waiting', () => {
    const keys = (f: Partial<SuggestionFacts>) => pickSuggestions(facts(f)).map((s) => s.key)
    expect(keys(all)).toEqual(['over', 'no-project', 'stopped'])
    expect(keys({ ...all, projects: [] })).toEqual(['no-project', 'stopped', 'no-kind'])
    expect(keys({ ...all, projects: [], noProject: null, stopped: [] })).toEqual(['no-kind', 'waiting'])
    expect(keys({})).toEqual([])
  })

  it('says over before heading over, names the furthest, and counts several', () => {
    const [over] = pickSuggestions(facts({ projects: views(partOf('h', 'Heading', 80, 100), partOf('o', 'Over', 130, 100)) }))
    expect(over).toMatchObject({ title: 'Over is $30 over my part', to: '/projects/o', action: 'Ask for budget' })
    const [two] = pickSuggestions(facts({ projects: views(partOf('a', 'A', 110, 100), partOf('b', 'B', 150, 100)) }))
    expect(two).toMatchObject({ title: '2 projects are over my part', detail: 'The furthest over is B, by $50', to: '/projects/b' })
    const [heading] = pickSuggestions(facts({ projects: views(partOf('h', 'Heading', 80, 100)) }))
    expect(heading!.title).toBe('Heading is heading $78 over my part')
  })

  it.each([
    ['under a dollar with no project', { noProject: { usd: 0.4, sessions: 1 } }],
    ['nothing to sort', { noProject: { usd: 20, sessions: 0 } }],
    ['a little with no kind', { noKindUsd: 49 }],
  ])('leaves out %s', (_n, f) => {
    expect(pickSuggestions(facts(f))).toEqual([])
  })

  it('opens Sort my work on the tab the suggestion is about, and always offers it', async () => {
    stubState()
    const navigate = vi.fn()
    vi.stubGlobal('navigateTo', navigate)
    const w = mount(Suggestions, { props: { suggestions: pickSuggestions(facts({ noKindUsd: 60, waiting: 1 })), needs: null }, global })
    const sort = useSortMyWork()
    await w.get('[data-testid="suggestion-no-kind"] button').trigger('click')
    expect(sort.tab.value).toBe('kind')
    await w.get('[data-testid="sort-my-work"]').trigger('click')
    expect(sort.tab.value).toBe('first')
    await w.get('[data-testid="suggestion-waiting"] button').trigger('click')
    expect(navigate).toHaveBeenCalledWith('/inbox')
  })
})

describe('Home: my projects', () => {
  const parts = (n: number) => Array.from({ length: n }, (_, i) => partOf(`p${i}`, `Project ${i}`, 100 + i, 300, i === 0 ? { equal_split: true } : {}))
  function show(n: number, stored: string | null = null) {
    const cookie = ref(stored)
    const names: string[] = []
    vi.stubGlobal('useCookie', (name: string) => {
      names.push(name)
      return cookie
    })
    const month = monthOf(parts(n).flatMap((p): CellSpec[] => [{ project: p.code, usd: Number(p.used_usd), tool: 'claude' }]))
    const w = mount(Projects, {
      props: { projects: projectViews(parts(n), month.cube, PACE), cube: month.cube, month: month.month, pace: PACE, partial: false },
      global,
    })
    return { w, cookie, names }
  }
  const shape = (w: ReturnType<typeof show>['w']) => (w.find('[data-testid="project-cards"]').exists() ? 'details' : 'summary')

  it('names money on a project I am not on in one line, with no card and no way to a page I cannot open', () => {
    const parts = [partOf('IN', 'Mine', 20, 50), partOf('OUT', 'Not mine', 13, null, { role: 'none' })]
    const month = monthOf(parts.map((p) => ({ project: p.code, usd: Number(p.used_usd) })))
    vi.stubGlobal('useCookie', () => ref(null))
    const w = mount(Projects, { props: { projects: projectViews(parts, month.cube, PACE), cube: month.cube, month: month.month, pace: PACE, partial: false }, global })
    expect(w.find('[data-testid="project-IN"]').exists()).toBe(true)
    expect(w.find('[data-testid="project-OUT"]').exists()).toBe(false)
    expect(w.get('[data-testid="projects-elsewhere"]').text()).toContain('$13 (Not mine)')
    expect(w.html()).not.toContain('/projects/OUT')
  })

  it('ends the month on the project page\'s own figure, from the last settled days and not the whole month', () => {
    const series = [100, ...Array(18).fill(0), 10, 10, 10, 10, 4]
    const people = new Map(series.map((usd, i) => [`2026-12-${String(i + 1).padStart(2, '0')}`, usd]))
    const theirs = forecastEnd({ from: '2026-12-01', through: '2026-12-24', daysTotal: 31, settledDays: 23, used: 144, people })
    const pace = { month: '2026-12', daysElapsed: 24, daysInMonth: 31 }
    expect(monthEnd(144, series, false, pace)).toBe(theirs)
    expect(theirs).toBeCloseTo(144 + (40 / 14) * 7)
    expect(monthEnd(144, series, true, pace)).toBeNull()
    expect(monthEnd(144, [0, 0], false, pace)).toBeNull()
    expect(monthEnd(5, [5], false, { ...pace, daysElapsed: 1 })).toBeNull()
  })

  it('shows in both views that a project opens on a click', () => {
    for (const n of [2, 7]) {
      const row = show(n).w.get('button.cursor-pointer').element.closest('.group')!
      expect([...row.classList]).toEqual(expect.arrayContaining(['group', 'cursor-pointer']))
      expect([...row.classList].some((c) => c.startsWith('hover:bg-'))).toBe(true)
    }
  })

  it('is Details for up to six projects and Summary beyond, until the person chooses', () => {
    expect(shape(show(6).w)).toBe('details')
    expect(shape(show(7).w)).toBe('summary')
  })

  it('keeps the choice in the Home cookie and renders it first time', async () => {
    expect(shape(show(2, 'summary').w)).toBe('summary')
    const { w, cookie, names } = show(8)
    await w.get('button[aria-pressed="false"]').trigger('click')
    expect(cookie.value).toBe('details')
    expect(shape(w)).toBe('details')
    expect(names).toEqual(['ts-home-projects'])
  })

  it('opens my part of a project in the drawer, with both ways on', async () => {
    const { w } = show(2)
    expect(w.find('[data-testid="project-drawer"]').exists()).toBe(false)
    await w.get('[data-testid="project-p0"] button').trigger('click')
    const drawer = w.get('[data-testid="project-drawer"]')
    expect(drawer.text()).toContain('of my $300')
    expect(drawer.get('[data-testid="drawer-project-page"]').attributes('href')).toBe('/projects/p0')
    expect(drawer.get('[data-testid="drawer-sessions"]').attributes('href')).toBe('/usage?project=p0#sessions')
    expect(drawer.find('[data-testid="drawer-equal-split"]').exists()).toBe(true)
    expect(w.get('[data-testid="project-page-p1"]').attributes('href')).toBe('/projects/p1')
  })
})

describe('Home: by tool', () => {
  const CELLS: CellSpec[] = [
    { project: null, usd: 90, tool: 'claude', model: 'Opus' },
    { project: null, usd: 30, tool: 'github-copilot', model: 'GPT' },
  ]
  const show = (cells = CELLS) => {
    const month = monthOf(cells)
    return mount(ByTool, { props: { cube: month.cube, month: month.month, budget: 200 }, global })
  }

  it('has a card for up to four tools, and a list beyond', () => {
    expect(show().findAll('[data-testid="tool-cards"] button')).toHaveLength(2)
    const five = ['claude', 'github-copilot', 'codex', 'm365-copilot', 'other'].map((tool, i) => ({ project: null, tool, usd: 10 + i }))
    const w = show(five)
    expect(w.find('[data-testid="tool-cards"]').exists()).toBe(false)
    expect(w.find('[data-testid="tool-list"]').exists()).toBe(true)
  })

  const surfaces = (...tools: string[]) => ({ claude: { surfaces: tools.map((tool) => ({ tool, usd: '45' })) } })

  it('shows where inside the tool on show without a pick, reading it after the page has drawn', async () => {
    const fetch = vi.fn(async () => surfaces('claude-code', 'claude-chat'))
    vi.stubGlobal('$fetch', fetch)
    const w = show()
    expect(w.text()).toContain('Where in Claude')
    expect(w.get('[data-testid="tool-models"]').text()).toContain('Opus')
    await flushPromises()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledWith('/api/v1/me/usage/tool', { query: { tool: 'claude', month: '2026-11' } })
    expect(w.get('[data-testid="tool-where"]').text()).toContain('Claude Code')
    await w.get('[data-testid="tool-github-copilot"]').trigger('click')
    await flushPromises()
    expect(fetch).toHaveBeenLastCalledWith('/api/v1/me/usage/tool', { query: { tool: 'github-copilot', month: '2026-11' } })
  })

  it('hides the block when there is one place, and does not read a tool that can only have one', async () => {
    const fetch = vi.fn(async () => surfaces('claude-code'))
    vi.stubGlobal('$fetch', fetch)
    const one = show()
    await flushPromises()
    expect(one.find('[data-testid="tool-places"]').exists()).toBe(false)
    fetch.mockClear()
    const codex = show([{ project: null, usd: 9, tool: 'codex', model: 'GPT' }])
    await flushPromises()
    expect(codex.find('[data-testid="tool-places"]').exists()).toBe(false)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('says it could not read, and tries again', async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValue(surfaces('claude-code', 'claude-chat'))
    vi.stubGlobal('$fetch', fetch)
    const w = show()
    await flushPromises()
    await w.get('[role="alert"] button').trigger('click')
    await flushPromises()
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(w.find('[data-testid="tool-where"]').exists()).toBe(true)
  })
})
