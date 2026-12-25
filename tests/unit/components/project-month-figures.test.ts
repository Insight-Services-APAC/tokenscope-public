// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { ref } from 'vue'
import ProjectBreakdown from '../../../app/components/projects/page/ProjectBreakdown.vue'
import ProjectGoingCard from '../../../app/components/projects/page/ProjectGoingCard.vue'
import ProjectCardTile from '../../../app/components/projects/list/ProjectCardTile.vue'
import { projectRow } from '../../../app/components/projects/list/model'
import { projectCard } from '../../helpers/project-card'
import type { SpendCube } from '../../../shared/schemas/my-month'

const ME = '9a1e0000-0000-4000-8000-000000000101'
const BEN = '9a1e0000-0000-4000-8000-000000000102'
const stubs = { NuxtLink: { props: ['to'], template: '<a><slot /></a>' }, InfoDot: true, teleport: true }

afterEach(() => {
  vi.unstubAllGlobals()
})

const cube: SpendCube = {
  axis: 'day',
  points: ['2026-12-01'],
  partial: null,
  projects: [],
  tools: [{ key: 'claude', label: 'Claude' }],
  models: [{ key: 'm', label: 'M' }],
  kinds: [],
  people: [{ key: ME, label: 'Priya' }, { key: BEN, label: 'Ben' }],
  cells: [[0, -1, 0, 0, -1, 0, 627], [0, -1, 0, 0, -1, 1, 912]],
  unpriced_tools: [],
}
const frame = { kind: 'month', from: '2026-12-01', to: '2026-12-31', since_label: 'this month' }

describe('each person’s part of the budget', () => {
  const draw = (personParts: unknown) => {
    vi.stubGlobal('useFetch', () => ({ data: ref(null), error: ref(null), refresh: vi.fn() }))
    return mount(ProjectBreakdown, {
      props: {
        data: { team: { member_count: 2, members: [] }, viewer: { access: 'member' } } as never,
        outlook: { cube, frame, by_tool: [], by_kind: [], person_parts: personParts } as never,
        state: 'ready', me: ME, base: '/x', windowParams: {}, askWindow: {}, periodWord: 'December', peopleTitle: '2 people', listTotals: false,
      },
      global: { stubs },
    }).get('[data-testid="explorer-person"]')
  }

  it('says how far over or left only the listed people are', () => {
    const people = draw([{ person: BEN, part_usd: '800.00' }])
    expect(people.text()).toContain('$112 over')
    expect(people.text()).not.toContain('left')
    expect(people.findAll('[data-testid="part-tick"]')).toHaveLength(1)
    expect(draw([{ person: ME, part_usd: '800.00' }]).text()).toContain('$173 left')
  })

  it('draws no tick and no words when the server lists nobody', () => {
    const people = draw([])
    expect(people.text()).not.toMatch(/over|left/)
    expect(people.find('[data-testid="part-tick"]').exists()).toBe(false)
  })
})

describe('the month before', () => {
  const going = (previous: unknown) =>
    mount(ProjectGoingCard, { props: { outlook: { cube, frame, previous_month: previous } as never, velocity: { is_flagged: false } as never }, global: { stubs } }).text()

  it('is named, with a plus when some of it has no price', () => {
    expect(going({ month: '2026-11', usd: '2410.00', at_least: false })).toContain('All November$2,410')
    expect(going({ month: '2026-11', usd: '2410.00', at_least: true })).toContain('$2,410+')
  })

  it('is left out when there is none', () => {
    expect(going(null)).not.toContain('All ')
  })
})

describe('the people split on a card', () => {
  const card = (split: { others_usd: string[]; top: { name: string; usd: string } | null; more: number }, mine = '20.00', members = 3) => {
    const row = projectRow(projectCard({ people_split: split, mine_mtd_usd: mine, member_count: members }), { today: '2026-12-24', settled: '2026-12-23', daysInMonth: 31, lastMonth: null })
    return mount(ProjectCardTile, { props: { row, month: '2026-12', daysInMonth: 31 }, global: { stubs: { ...stubs, KitMonthLine: true, TotalsFreshnessChip: true, ProjectPageLink: true, ProjectRowNotes: true } } }).get('[data-testid="mine-ACME-1"]')
  }
  const segments = (w: ReturnType<typeof card>) => w.findAll('[data-segment]').map((n) => n.attributes('data-segment'))

  it('names the largest other person and counts the rest', () => {
    const w = card({ others_usd: ['30.00', '10.00'], top: { name: 'Tom', usd: '30.00' }, more: 1 })
    expect(w.text()).toContain('Tom$30, 1 more')
    expect(segments(w)).toEqual(['mine', 'other', 'other'])
  })

  it('says only how many members there are when nobody else used it', () => {
    expect(card({ others_usd: [], top: null, more: 0 }).text()).not.toContain('Tom')
    expect(card({ others_usd: [], top: null, more: 0 }, '10.00', 3).text()).toContain('2 others')
  })

  it('draws my bar alone, or none, when the split is empty', () => {
    expect(segments(card({ others_usd: [], top: null, more: 0 }))).toEqual(['mine'])
    const nothing = card({ others_usd: [], top: null, more: 0 }, '0.00', 1)
    expect(nothing.find('[data-testid="mine-share-bar-ACME-1"]').exists()).toBe(false)
    expect(nothing.text()).toContain('Only me')
  })
})
