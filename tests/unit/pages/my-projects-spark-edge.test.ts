// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { defineComponent, ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { stubServerClock } from '../../helpers/server-clock'
import ProjectsPage from '../../../app/pages/projects/index.vue'
import type { ProjectCard } from '../../../shared/schemas/usage'

const SERVER_NOW = '2026-08-15T12:00:00Z'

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
  velocity: { current_week_usd: '20.00', trailing_mean_usd: '15.00', delta_pct: 0.33, is_flagged: true },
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

async function mountPage(projects: ProjectCard[]) {
  vi.stubGlobal('fmtUsd', fmtUsd)
  vi.stubGlobal('useSession', () => ({ session: ref({ teammateId: 't1' }), ensure: async () => {} }))
  vi.stubGlobal('useRoute', () => ({ query: {} }))
  vi.stubGlobal('useFetch', () => ({
    data: ref({ projects, total: projects.length, untagged_usd: '0.00' }),
    pending: ref(false),
    error: ref(null),
  }))
  const Parent = defineComponent({
    components: { ProjectsPage },
    template: '<Suspense><ProjectsPage /></Suspense>',
  })
  const w = mount(Parent, { global: { stubs: STUBS, mocks: { fmtUsd } } })
  await flushPromises()
  return w
}

const linePoints = (w: Awaited<ReturnType<typeof mountPage>>) =>
  w.find('[data-testid="month-spark-line"]').attributes('points')!.split(' ')

beforeEach(() => stubServerClock(SERVER_NOW))
afterEach(() => vi.unstubAllGlobals())

describe('the card spark never pads the still-filling day', () => {
  it('draws the settled days only when today carries nothing yet', async () => {
    const w = await mountPage([card({ spark: [{ day: '2026-08-01', cost_usd: '4.00' }] })])
    expect(linePoints(w)).toHaveLength(14)
    expect(w.find('[data-testid="month-spark-endpoint"]').attributes('data-partial')).toBe('false')
  })

  it('a settled day with no rows is still a measured zero', async () => {
    const w = await mountPage([card({ spark: [{ day: '2026-08-14', cost_usd: '9.00' }] })])
    const pts = linePoints(w)
    expect(pts).toHaveLength(14)
    expect(pts[0]!.split(',')[1]).toBe('26.0')
    expect(pts[13]!.split(',')[1]).toBe('2.0')
  })

  it('admits today when it CARRIES spend, and marks that point partial', async () => {
    const w = await mountPage([
      card({
        spark: [
          { day: '2026-08-14', cost_usd: '9.00' },
          { day: '2026-08-15', cost_usd: '3.00' },
        ],
      }),
    ])
    expect(linePoints(w)).toHaveLength(14)
    const end = w.find('[data-testid="month-spark-endpoint"]')
    expect(end.attributes('data-partial')).toBe('true')
    expect(end.attributes('fill')).toBe('var(--paper)')
  })
})
