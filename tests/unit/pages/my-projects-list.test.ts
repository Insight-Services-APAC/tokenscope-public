// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { defineComponent, ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { stubServerClock } from '../../helpers/server-clock'
import { projectCard as card } from '../../helpers/project-card'
import ProjectsPage from '../../../app/pages/projects/index.vue'
import type { ProjectCard } from '../../../shared/schemas/usage'

const LAST = { kind: 'last', month: '2026-07', last_day: '2026-07-31', days_in_month: 31 }
const STUBS = {
  UiEmptyState: { props: ['headline', 'sub'], template: '<div>{{ headline }}</div>' },
  InfoDot: true,
  AlertsAlertList: true,
  ProjectRequestsPanel: true,
  ProjectsWaiting: { props: ['untaggedUsd'], template: '<div data-testid="waiting-stub">{{ untaggedUsd }}</div>' },
  NuxtLink: { props: ['to'], template: '<a :href="typeof to === \'string\' ? to : \'#\'"><slot /></a>' },
}

async function mountPage(projects: ProjectCard[], query: Record<string, string> = {}, period?: typeof LAST, view: string | null = null) {
  vi.stubGlobal('useSession', () => ({ session: ref({ teammateId: 't1' }), ensure: async () => {} }))
  vi.stubGlobal('useRoute', () => ({ query }))
  vi.stubGlobal('useCookie', () => ref(view))
  vi.stubGlobal('useFetch', () => ({ data: ref({ projects, total: projects.length, untagged_usd: '12.34', period }), pending: ref(false), error: ref(null) }))
  const Parent = defineComponent({ components: { ProjectsPage }, template: '<Suspense><ProjectsPage /></Suspense>' })
  const w = mount(Parent, { global: { stubs: STUBS } })
  await flushPromises()
  return w
}
type Page = Awaited<ReturnType<typeof mountPage>>
const text = (w: Page, id: string) => w.find(`[data-testid="${id}"]`).text()
const has = (w: Page, id: string) => w.find(`[data-testid="${id}"]`).exists()
const cards = (w: Page) => w.findAll('[data-testid^="project-card-"]').map((c) => c.attributes('data-testid'))

beforeEach(() => stubServerClock('2026-08-15T12:00:00Z'))
afterEach(() => vi.unstubAllGlobals())

describe('/projects: a card', () => {
  it('shows the month end the server sent, and what is over or to spare', async () => {
    const w = await mountPage([card({ forecast_end_usd: '199.00' })])
    expect(text(w, 'heading-ACME-1')).toBe('Heading for $199, $1.00 to spare')
  })

  it('shows no month end at all when the server sends null', async () => {
    const w = await mountPage([card({ forecast_end_usd: null })])
    expect(has(w, 'heading-ACME-1')).toBe(false)
    expect(text(w, 'projects-total')).not.toContain('Month end')
    expect(text(w, 'project-card-ACME-1')).not.toContain('Heading for')
  })

  it('states used against budget, my own part, the project page button and rising spend', async () => {
    const w = await mountPage([card({ velocity: { current_week_usd: '20', trailing_mean_usd: '10', delta_pct: 1, is_flagged: true } })])
    expect(text(w, 'spend-line-ACME-1')).toContain('$60')
    expect(text(w, 'spend-line-ACME-1')).toContain('of $200')
    expect(text(w, 'mine-ACME-1')).toContain('Me $20')
    expect(text(w, 'mine-ACME-1')).toContain('2 others')
    expect(w.find('[data-testid="project-page-ACME-1"]').attributes('href')).toBe('/projects/ACME-1')
    expect(has(w, 'velocity-flag')).toBe(true)
  })

  it('names the month when the project has an end date, as its page covers the whole project', async () => {
    expect(text(await mountPage([card({ end_date: '2026-12-01T00:00:00Z' })]), 'spend-line-ACME-1')).toContain('of $200 in August')
    expect(text(await mountPage([card()]), 'spend-line-ACME-1')).not.toContain('August')
  })

  it('says at least for a total that leaves out unpriced usage', async () => {
    const w = await mountPage([card({ lower_bound: true, forecast_end_usd: null })])
    expect(text(w, 'spend-line-ACME-1').toLowerCase()).toContain('at least')
    expect(text(w, 'pace-ACME-1')).toBe('Incomplete')
  })
})

describe('/projects: the list', () => {
  const two = [
    card({ id: '1', code: 'RUN', role: 'manager' }),
    card({ id: '2', code: 'JOIN', role: 'member', mtd_cost_usd: '300.00' }),
  ]
  it('groups by role only for someone with both', async () => {
    const both = await mountPage(two)
    expect(text(both, 'projects-group-manage')).toContain('I manage')
    expect(text(both, 'projects-group-work')).toContain('I work on')
    const one = await mountPage([card()])
    expect(has(one, 'projects-group-manage')).toBe(false)
    expect(text(one, 'projects-group-all')).not.toContain('I work on')
  })

  it('filters by where projects stand, and clears', async () => {
    const w = await mountPage(two)
    await w.find('[data-testid="projects-stand-over"]').trigger('click')
    expect(cards(w)).toEqual(['project-card-JOIN'])
    await w.find('[data-testid="projects-filter-clear"]').trigger('click')
    expect(cards(w)).toHaveLength(2)
  })

  it('draws cards up to six and rows beyond, unless the reader chose', async () => {
    const many = Array.from({ length: 7 }, (_, i) => card({ id: `${i}`, code: `P${i}` }))
    const w = await mountPage(many)
    expect(cards(w)).toHaveLength(0)
    expect(has(w, 'project-row-P0')).toBe(true)
    expect(cards(await mountPage(many, {}, undefined, 'details'))).toHaveLength(7)
  })

  it('counts an ended project’s spend, lists it, and folds the quiet ones', async () => {
    const w = await mountPage([
      card(),
      card({ id: 'e1', code: 'PAID', ended: true, ended_before_period: true, mtd_cost_usd: '12.40', forecast_end_usd: null }),
      card({ id: 'e2', code: 'GONE', ended: true, ended_before_period: true, mtd_cost_usd: '0.00', forecast_end_usd: null }),
    ])
    expect(text(w, 'project-ended-spend-PAID')).toContain('$12.40 this month')
    expect(has(w, 'project-ended-GONE')).toBe(false)
    await w.find('[data-testid="projects-ended-toggle"]').trigger('click')
    expect(has(w, 'project-ended-GONE')).toBe(true)
  })

  it('last month has facts only: no month end, no day count, nothing to sort', async () => {
    const w = await mountPage([card({ forecast_end_usd: null })], { period: 'last' }, LAST)
    expect(text(w, 'projects-lane-pill')).toContain('July 2026')
    expect(text(w, 'projects-lane-pill')).not.toContain('day ')
    expect(has(w, 'heading-ACME-1')).toBe(false)
    expect(text(w, 'waiting-stub')).toBe('0')
  })

  it('says when there is no membership', async () => {
    const w = await mountPage([])
    expect(w.text()).toContain('No project memberships')
  })
})
