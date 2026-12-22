// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { defineComponent, ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { stubServerClock } from '../../helpers/server-clock'
import ProjectsPage from '../../../app/pages/projects/index.vue'
import type { ProjectCard } from '../../../shared/schemas/usage'

const card = (over: Partial<ProjectCard> = {}): ProjectCard => ({
  id: 'p1',
  code: 'ACME-1',
  display_name: 'Acme Platform',
  type: 'billable',
  wbs_code: null,
  end_date: null,
  ended: false,
  member_count: 3,
  mtd_cost_usd: '60.00',
  assigned_usd: '0.00',
  assigned_people: 0,
  allocation_usd: '200.00',
  utilisation: 0.3,
  projected_exhaustion_date: null,
  velocity: { current_week_usd: '20.00', trailing_mean_usd: '15.00', delta_pct: 0.33, is_flagged: false },
  mine_mtd_usd: '20.00',
  spark: [{ day: '2026-08-01', cost_usd: '4.00' }],
  ...over,
})

const STUBS = {
  UiPageHead: true,
  UiCard: { template: '<div><slot /></div>' },
  UiBadge: { template: '<span><slot /></span>' },
  UiEmptyState: true,
  ChartsUtilBar: true,
  InfoDot: true,
  NuxtLink: { props: ['to'], template: '<a><slot /></a>' },
}
const fmtUsd = (v: string | number) => `$${Number(v).toFixed(2)}`
const LAST = { kind: 'last', month: '2026-07', last_day: '2026-07-31', days_in_month: 31 }

async function mountPage(projects: ProjectCard[], query: Record<string, string> = {}, period?: typeof LAST) {
  vi.stubGlobal('fmtUsd', fmtUsd)
  vi.stubGlobal('useSession', () => ({ session: ref({ teammateId: 't1' }), ensure: async () => {} }))
  vi.stubGlobal('useRoute', () => ({ query }))
  vi.stubGlobal('useFetch', () => ({
    data: ref({ projects, total: projects.length, untagged_usd: '0.00', period }),
    pending: ref(false),
    error: ref(null),
  }))
  const Parent = defineComponent({ components: { ProjectsPage }, template: '<Suspense><ProjectsPage /></Suspense>' })
  const w = mount(Parent, { global: { stubs: STUBS, mocks: { fmtUsd } } })
  await flushPromises()
  return w
}

beforeEach(() => stubServerClock('2026-08-15T12:00:00Z'))
afterEach(() => vi.unstubAllGlobals())

describe('/projects: an incomplete agent total states no budget status', () => {
  it('shows an Incomplete pill and no percentage, projection or bar', async () => {
    const w = await mountPage([card({ agent_incomplete: true })])
    expect(w.find('[data-testid="pace-ACME-1"]').text()).toBe('Incomplete')
    const line = w.find('[data-testid="spend-line-ACME-1"]').text()
    expect(line).toContain('$60.00 of $200.00')
    expect(line).not.toContain('% used')
    expect(line).not.toContain('on pace')
    expect(w.find('charts-util-bar-stub').exists()).toBe(false)
  })

  it('a card without the field keeps its pill, percentage, projection and bar', async () => {
    const w = await mountPage([card()])
    expect(w.find('[data-testid="pace-ACME-1"]').text()).toBe('Healthy')
    expect(w.find('[data-testid="spend-line-ACME-1"]').text()).toContain('30% used')
    expect(w.find('charts-util-bar-stub').exists()).toBe(true)
  })

  it('sorts with the unknowns: after healthy and over, before not-started', async () => {
    const w = await mountPage([
      card({ id: 'a', code: 'INC', agent_incomplete: true, mtd_cost_usd: '300.00' }),
      card({ id: 'b', code: 'NS', mtd_cost_usd: '0.00' }),
      card({ id: 'c', code: 'OK' }),
      card({ id: 'd', code: 'OVER', mtd_cost_usd: '250.00' }),
    ])
    const order = w.findAll('[data-testid^="project-card-"]').map((c) => c.attributes('data-testid'))
    expect(order).toEqual(['project-card-OVER', 'project-card-OK', 'project-card-INC', 'project-card-NS'])
  })

  it('last month: the pill says Incomplete too, never Within budget', async () => {
    const w = await mountPage([card({ agent_incomplete: true })], { period: 'last' }, LAST)
    expect(w.find('[data-testid="pace-ACME-1"]').text()).toBe('Incomplete')
  })
})

describe('/projects: a total that leaves out unpriced usage reads as a lower bound', () => {
  it('reads "at least" for amount and share, with no projection and no Healthy pill', async () => {
    const w = await mountPage([card({ lower_bound: true, mtd_cost_usd: '61.00' })])
    const line = w.find('[data-testid="spend-line-ACME-1"]').text()
    expect(line).toBe('at least $61.00 of $200.00 · at least 30% used')
    expect(w.find('[data-testid="pace-ACME-1"]').text()).toBe('Incomplete')
  })

  it('over its budget it still reads over, and last month never reads Within budget', async () => {
    const over = await mountPage([card({ lower_bound: true, mtd_cost_usd: '250.00' })])
    expect(over.find('[data-testid="pace-ACME-1"]').text()).toBe('Over')
    const last = await mountPage([card({ lower_bound: true })], { period: 'last' }, LAST)
    expect(last.find('[data-testid="pace-ACME-1"]').text()).toBe('Incomplete')
  })

  it('no pace is read from a lower bound: only known spend over the budget says Over, never the estimate for days still filling', async () => {
    const pace = await mountPage([card({ lower_bound: true, mtd_cost_usd: '190.00', filling_estimate_usd: '20.00' })])
    expect(pace.find('[data-testid="pace-ACME-1"]').text()).toBe('Incomplete')
    const noBudget = await mountPage([card({ lower_bound: true, mtd_cost_usd: '0.00', allocation_usd: '0.00' })])
    expect(noBudget.find('[data-testid="pace-ACME-1"]').text()).toBe('No budget set')
  })

  it('a floor of $0 reads Unknown, never $0.00 or 0%', async () => {
    const w = await mountPage([card({ lower_bound: true, mtd_cost_usd: '0.00' })])
    expect(w.find('[data-testid="spend-line-ACME-1"]').text()).toBe('Unknown of $200.00 · Unknown share')
    expect(w.find('[data-testid="pace-ACME-1"]').text()).toBe('Incomplete')
  })
})

describe('/projects: agent days still filling count at the estimate in pace and projection', () => {
  it('$80 spent and a $20 estimate against $200 is on pace to exceed, and the line shows the actual spend', async () => {
    const without = await mountPage([card({ mtd_cost_usd: '80.00' })])
    expect(without.find('[data-testid="pace-ACME-1"]').text()).not.toBe('On pace to exceed')
    const w = await mountPage([card({ mtd_cost_usd: '80.00', filling_estimate_usd: '20.00' })])
    expect(w.find('[data-testid="pace-ACME-1"]').text()).toBe('On pace to exceed')
    const line = w.find('[data-testid="spend-line-ACME-1"]').text()
    expect(line).toContain('$80.00 of $200.00')
    expect(line).toContain('40% used')
    expect(line).toContain('on pace for ~$206.67')
  })
})

describe('/projects: still-filling agent days are not drawn as a dip', () => {
  const days = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ day: `2026-08-${String(i + 1).padStart(2, '0')}`, cost_usd: '10.00' }))
  const points = (w: Awaited<ReturnType<typeof mountPage>>) =>
    w.find('[data-testid="month-spark-line"]').attributes('points')!.split(' ')

  it('draws all settled days when nothing is filling', async () => {
    const w = await mountPage([card({ spark: days(14) })])
    expect(points(w)).toHaveLength(14)
  })

  it('stops at the last full day and closes on the first filling day as the one partial point', async () => {
    const spark = [...days(12), { day: '2026-08-13', cost_usd: '3.00' }]
    const w = await mountPage([card({ spark, agent_still_filling: ['2026-08-13', '2026-08-14'] })])
    expect(points(w)).toHaveLength(12)
    expect(w.find('[data-testid="month-spark-endpoint"]').attributes('data-partial')).toBe('true')
  })
})
