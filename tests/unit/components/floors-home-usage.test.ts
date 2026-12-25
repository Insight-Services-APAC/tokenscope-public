// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { kitAmount, kitFloorUsd, kitPoint, kitUsd } from '../../../app/components/kit/format'
import { projectViews } from '../../../app/components/home/project-views'
import Projects from '../../../app/components/home/Projects.vue'
import ByTool from '../../../app/components/home/ByTool.vue'
import QuotaLine from '../../../app/components/usage/QuotaLine.vue'
import SessionRow from '../../../app/components/usage/SessionRow.vue'
import { monthOf, partOf } from '../../helpers/home-month'

// why(invariant): an amount that may be short is a floor: rounded down, never a month end, share or "left" worked from it, and "No price yet" when nothing has a price.
const global = { stubs: { NuxtLink: true, Icon: true, Teleport: true, KitSelect: true } }
afterEach(() => vi.unstubAllGlobals())
const pace = { month: '2026-11', daysElapsed: 10, daysInMonth: 30 }

describe('a floor is rounded down', () => {
  it('in whole dollars', () => {
    expect(kitFloorUsd(99.99)).toBe(kitUsd(99))
    expect(kitAmount(10.6, true)).toBe(`at least ${kitUsd(10)}`)
  })

  it('in cents under $10, and one under a cent is not known', () => {
    expect(kitAmount(4.129, true)).toBe('at least $4.12')
    expect(kitAmount(0.004, true)).toBe('No price yet')
    expect(kitPoint(0, true)).toBe('nothing with a price')
    expect(kitPoint(0, false)).toBe('$0')
  })
})

describe('Home project figures with a feed late', () => {
  const month = monthOf([{ day: 5, usd: 40, project: 'P' }], { projects: [partOf('P', 'Harbour', 40, 100)] })

  it('are floors with no month end and no verdict', () => {
    expect(projectViews(month.projects, month.cube, pace)[0]).toMatchObject({ atLeast: false, state: expect.anything() })
    expect(projectViews(month.projects, month.cube, pace, true)[0]).toMatchObject({ atLeast: true, forecast: null, state: null })
  })

  it('a list row with nothing priced says so', async () => {
    const projects = projectViews([partOf('P', 'Harbour', 0, 100, { at_least: true })], month.cube, pace)
    vi.stubGlobal('useCookie', () => ref('summary'))
    const w = mount(Projects, { props: { projects, cube: month.cube, month: '2026-11', pace, partial: false } as never, global })
    await flushPromises()
    expect(w.text()).toContain('No price yet')
    expect(w.text()).not.toContain('$0')
  })
})

describe('a tool row that is a floor', () => {
  it('takes no share of the budget', () => {
    const show = (atLeast: boolean) => {
      const month = monthOf([{ day: 5, usd: 40, project: 'P' }])
      if (atLeast) month.cube.unpriced_tools = [0]
      return mount(ByTool, { props: { cube: month.cube, month: '2026-11', budget: 100 } as never, global }).text()
    }
    expect(show(false)).toContain('%')
    expect(show(true)).not.toContain('%')
  })
})

describe('the quota line with usage not yet received', () => {
  it('never says what is left', () => {
    const quota = { quota_usd: '100.00', quota_used_usd: '40.00', base_allowance_usd: '0.00', allocation_usd: '100.00' }
    const text = mount(QuotaLine, { props: { quota, month: '2026-11', late: true } as never }).text()
    expect(text).toContain("Some usage hasn't arrived yet, so what is left isn't known")
    expect(text).not.toContain('left of your')
  })
})

describe('a session row whose usage lacks a price', () => {
  const show = (month_usd: string, at_least: boolean) => {
    const row = { source: 'session', id: 's1', tool: 'codex', month_usd, full_usd: month_usd, at_least, first_at: '2026-11-05T10:00:00.000Z', last_at: '2026-11-05T11:00:00.000Z', first_day: '2026-11-05', last_day: '2026-11-05', models: [], project: null, kind: null, several_projects: false, several_kinds: false, locked: null }
    return mount(SessionRow, { props: { row, max: 10, ticked: false, busy: false, changed: false, projects: [], kinds: [] } as never, global }).text()
  }

  it('says no price yet for nothing priced, and rounds the known part down', () => {
    expect(show('0.00', true)).toContain('No price yet')
    expect(show('0.00', true)).not.toContain('$0')
    expect(show('12.90', true)).toContain(kitUsd(12))
    expect(show('12.90', false)).toContain(kitUsd(13))
  })
})
