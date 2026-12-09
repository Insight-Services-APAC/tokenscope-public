// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import UnitEndingProjects from '../../../app/components/ai-budget/UnitEndingProjects.vue'
import UnitProjectPath from '../../../app/components/ai-budget/UnitProjectPath.vue'

afterEach(() => vi.unstubAllGlobals())

const ending = {
  unitId: 'u', today: '2026-12-08', from: '2026-12-08', to: '2027-01-07', months: [],
  totalMonthlyUsd: 3410, totalPeople: 11,
  projects: [
    { projectId: 'p1', name: 'Harbour Portal', endsOn: '2026-12-19', usageMonthlyUsd: 1870, people: 5, followPeople: 0, followName: null, followNamePeople: 0, followOthers: 0 },
    { projectId: 'p2', name: 'Atlas Migration', endsOn: '2026-12-31', usageMonthlyUsd: 1210, people: 4, followPeople: 4, followName: 'Atlas Phase 2', followNamePeople: 4, followOthers: 0 },
  ],
}

describe('projects ending', () => {
  it('draws the lead and one row each, with what follows', async () => {
    vi.stubGlobal('$fetch', () => Promise.resolve(ending))
    const w = mount(UnitEndingProjects, { props: { unitId: 'u' } })
    await flushPromises()
    expect(w.find('[data-testid="unit-ending-lead"]').text()).toContain('$3,410 a month')
    const rows = w.findAll('tbody tr')
    expect(rows).toHaveLength(2)
    expect(rows[0]!.text()).toContain('19 Dec')
    expect(rows[0]!.text()).toContain('$1,870')
    expect(rows[0]!.text()).toContain('Nothing set')
    expect(rows[1]!.text()).toContain('4 people are also on Atlas Phase 2')
  })
  it('is not shown when nothing is ending, or when the unit may not be read', async () => {
    vi.stubGlobal('$fetch', () => Promise.resolve({ ...ending, projects: [] }))
    const none = mount(UnitEndingProjects, { props: { unitId: 'u' } })
    await flushPromises()
    expect(none.find('[data-testid="unit-ending"]').exists()).toBe(false)
    vi.stubGlobal('$fetch', () => Promise.reject({ statusCode: 403 }))
    const denied = mount(UnitEndingProjects, { props: { unitId: 'u' } })
    await flushPromises()
    expect(denied.find('[data-testid="unit-ending"]').exists()).toBe(false)
  })
  it('says so when the read fails', async () => {
    vi.stubGlobal('$fetch', () => Promise.reject({ statusCode: 500 }))
    const w = mount(UnitEndingProjects, { props: { unitId: 'u' } })
    await flushPromises()
    expect(w.find('[role="alert"]').text()).toContain('could not be loaded')
  })
})

const month = (m: string, t: number, partial = false) => ({
  month: m, partial, totalUsd: 100, usd: { tagged: t, default: 20, earlier: 10, none: 70 - t },
  pct: { tagged: t, default: 20, earlier: 10, none: 70 - t },
})
const path = {
  unitId: 'u', today: '2026-12-08', settledThrough: '2026-12-07',
  sentence: "62% of December's usage so far was tagged by a person, a repo or a session, up from 41% in September. 9% still has no project.",
  months: [month('2026-07', 30), month('2026-08', 35), month('2026-09', 41), month('2026-10', 50), month('2026-11', 55), month('2026-12', 62, true)],
}

describe('how usage found its project', () => {
  it('draws six columns, the sentence and a legend, and swaps to a table', async () => {
    vi.stubGlobal('$fetch', () => Promise.resolve(path))
    const w = mount(UnitProjectPath, { props: { unitId: 'u' } })
    await flushPromises()
    expect(w.find('[data-testid="unit-path-sentence"]').text()).toContain('62%')
    expect(w.findAll('[data-testid^="unit-path-col-"]')).toHaveLength(6)
    expect(w.find('[data-testid="unit-path-col-2026-12"]').attributes('data-partial')).toBe('true')
    expect(w.find('[data-testid="unit-path-chart"]').attributes('aria-label')).toContain('December so far')
    expect(w.find('[data-testid="unit-path-legend"]').text()).toContain('No project')
    await w.find('[data-testid="unit-path-toggle"]').trigger('click')
    expect(w.find('[data-testid="unit-path-chart"]').exists()).toBe(false)
    expect(w.findAll('[data-testid="unit-path-table"] tbody tr')).toHaveLength(6)
    expect(w.find('[data-testid="unit-path-table"]').text()).toContain('62%')
  })
  it('lists usage on a project whose way was not recorded only while a shown month has some', async () => {
    vi.stubGlobal('$fetch', () => Promise.resolve(path))
    const w = mount(UnitProjectPath, { props: { unitId: 'u' } })
    await flushPromises()
    expect(w.find('[data-testid="unit-path-legend"]').text()).toContain('On a project, way not recorded')
    const none = { ...path, months: path.months.map((m) => ({ ...m, usd: { ...m.usd, earlier: 0 }, pct: { ...m.pct, earlier: 0 } })) }
    vi.stubGlobal('$fetch', () => Promise.resolve(none))
    const v = mount(UnitProjectPath, { props: { unitId: 'u' } })
    await flushPromises()
    expect(v.find('[data-testid="unit-path-legend"]').text()).not.toContain('way not recorded')
    expect(v.findAll('[data-testid="unit-path-legend"] li')).toHaveLength(3)
    await v.find('[data-testid="unit-path-toggle"]').trigger('click')
    expect(v.findAll('[data-testid="unit-path-table"] thead th')).toHaveLength(4)
    const tiny = { ...path, months: path.months.map((m) => ({ ...m, usd: { ...m.usd, earlier: 0 }, pct: { ...m.pct, earlier: 1 } })) }
    vi.stubGlobal('$fetch', () => Promise.resolve(tiny))
    const t = mount(UnitProjectPath, { props: { unitId: 'u' } })
    await flushPromises()
    expect(t.find('[data-testid="unit-path-legend"]').text()).toContain('way not recorded')
  })
  it('draws nothing for a unit the viewer may not read', async () => {
    vi.stubGlobal('$fetch', () => Promise.reject({ statusCode: 403 }))
    const w = mount(UnitProjectPath, { props: { unitId: 'u' } })
    await flushPromises()
    expect(w.find('[data-testid="unit-path"]').exists()).toBe(false)
  })
})
