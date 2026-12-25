// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import KitBars from '../../../app/components/kit/KitBars.vue'
import KitBudgetBar from '../../../app/components/kit/KitBudgetBar.vue'
import KitColumns from '../../../app/components/kit/KitColumns.vue'
import KitDrawer from '../../../app/components/kit/KitDrawer.vue'
import KitExplorer from '../../../app/components/kit/KitExplorer.vue'
import KitMonthLine from '../../../app/components/kit/KitMonthLine.vue'
import KitSelect from '../../../app/components/kit/KitSelect.vue'
import KitSwitch from '../../../app/components/kit/KitSwitch.vue'
import { budgetState } from '../../../app/components/kit/state'
import { moneyScale } from '../../../app/components/kit/scale'
import { monthLineGeometry } from '../../../app/components/kit/month-geometry'
import type { SpendCube } from '../../../shared/schemas/my-month'

let wrapper: VueWrapper | undefined
afterEach(() => wrapper?.unmount())

const cube: SpendCube = {
  axis: 'day',
  points: ['2026-12-01', '2026-12-02'],
  partial: '2026-12-02',
  projects: [{ key: 'a', label: 'Claims portal' }],
  tools: [{ key: 'claude', label: 'Claude' }],
  models: [],
  kinds: [],
  people: [],
  cells: [
    [0, 0, 0, -1, -1, -1, 30],
    [1, -1, 0, -1, -1, -1, 12],
  ],
  unpriced_tools: [],
}

describe('budgetState', () => {
  it('uses different words for my part and for a project', () => {
    expect(budgetState(120, null, 100)).toBe('over')
    expect(budgetState(120, null, 100, true)).toBe('over-part')
    expect(budgetState(50, 110, 100, true)).toBe('heading-over')
    expect(budgetState(50, 90, 100)).toBe('on-budget')
    expect(budgetState(50, 60, 100)).toBe('under')
    expect(budgetState(50, 90, 100, true)).toBe('within-part')
    expect(budgetState(50, 60, null)).toBeNull()
    expect(budgetState(1, null, 0)).toBe('over')
  })
})

describe('moneyScale', () => {
  it('steps in 1, 2, 2.5 or 5 times a power of ten, up to the first line at or above the largest value', () => {
    expect(moneyScale(2100).ticks).toEqual([0, 1000, 2000, 3000])
    expect(moneyScale(1401).ticks).toEqual([0, 500, 1000, 1500])
    expect(moneyScale(71).ticks).toEqual([0, 20, 40, 60, 80])
    expect(moneyScale(0.3).ticks).toEqual([0, 0.1, 0.2, 0.3])
    expect(moneyScale(0).top).toBe(1)
    for (const max of [0.01, 0.02, 0.03, 0.07, 0.1]) {
      const { top, ticks } = moneyScale(max)
      expect(new Set(ticks).size).toBe(ticks.length)
      expect(ticks.at(-1)).toBeCloseTo(top, 9)
      expect(top).toBeGreaterThanOrEqual(max)
    }
    for (const max of [3, 47, 990, 5200, 13350, 1_000_000]) {
      const { top, ticks } = moneyScale(max)
      const step = ticks[1]!
      expect([1, 2, 2.5, 5]).toContain(Number((step / 10 ** Math.floor(Math.log10(step))).toFixed(6)))
      expect(top).toBeGreaterThanOrEqual(max)
      expect(top - step).toBeLessThan(max)
    }
  })
})

describe('KitBudgetBar', () => {
  it('says what is left, hatches the month end and reads as one sentence', () => {
    wrapper = mount(KitBudgetBar, { props: { used: 600, budget: 800, forecast: 750 } })
    expect(wrapper.text()).toContain('$200 left')
    expect(wrapper.text()).toContain('Month end about $750')
    expect(wrapper.find('[data-testid="month-end"]').attributes('style')).toContain('width: 18.75%')
    expect(wrapper.find('[role="img"]').attributes('aria-label')).toBe('Used $600, budget $800, heading for $750 by month end')
  })

  it('does not promise what is left when some usage has no price, and a budget of nothing is a budget', () => {
    wrapper = mount(KitBudgetBar, { props: { used: 600, budget: 800, atLeast: true } })
    expect(wrapper.text()).toContain('up to $200 left')
    expect(wrapper.find('.text-rag-green').exists()).toBe(false)
    wrapper.unmount()
    wrapper = mount(KitBudgetBar, { props: { used: 50, budget: 0 } })
    expect(wrapper.text()).toContain('$50 over')
  })

  it('says over, at least, no budget and no price', () => {
    wrapper = mount(KitBudgetBar, { props: { used: 900, budget: 800, atLeast: true } })
    expect(wrapper.text()).toContain('$100 over')
    expect(wrapper.find('sup').exists()).toBe(true)
    wrapper.unmount()
    wrapper = mount(KitBudgetBar, { props: { used: 0, budget: null, atLeast: true } })
    expect(wrapper.text()).toContain('No price yet')
    expect(wrapper.text()).toContain('No budget')
  })
})

describe('KitSwitch, KitBars and KitSelect', () => {
  it('report a choice', async () => {
    wrapper = mount(KitSwitch, { props: { modelValue: 'a', label: 'View', options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] } })
    await wrapper.findAll('button')[1]!.trigger('click')
    expect(wrapper.emitted('update:modelValue')).toEqual([['b']])
    wrapper.unmount()
    wrapper = mount(KitSelect, { props: { modelValue: '', label: 'Project', none: 'No project', warn: true, options: [{ value: 'p', label: 'P' }] } })
    expect(wrapper.find('select').classes()).toContain('bg-warn-bg')
    await wrapper.find('select').setValue('p')
    expect(wrapper.emitted('update:modelValue')).toEqual([['p']])
  })

  it('folds rows past the limit into one line that keeps their sum, and picks a row', async () => {
    const rows = Array.from({ length: 9 }, (_, i) => ({ key: `k${i}`, label: `Row ${i}`, usd: 90 - i * 10 }))
    wrapper = mount(KitBars, { props: { rows, pickable: true, picked: 'k0' } })
    expect(wrapper.findAll('li')).toHaveLength(6)
    expect(wrapper.text()).toContain('3 more, $60')
    await wrapper.findAll('li button')[1]!.trigger('click')
    expect(wrapper.emitted('update:picked')).toEqual([['k1']])
  })
})

describe('KitBars beside the name', () => {
  it('leaves out the share and offers a line under each row', () => {
    wrapper = mount(KitBars, {
      props: { rows: [{ key: 'a', label: 'A', usd: 3 }, { key: 'b', label: 'B', usd: 1 }], beside: true },
      slots: { under: '<template #under="{ row }"><i>under-{{ row.key }}</i></template>' },
    })
    expect(wrapper.text()).not.toContain('%')
    expect(wrapper.findAll('i').map((n) => n.text())).toEqual(['under-a', 'under-b'])
  })
})

describe('KitColumns', () => {
  it('has one tab stop, walks points with the arrows and says each value', async () => {
    wrapper = mount(KitColumns, { attachTo: document.body, props: { points: cube.points, series: [30, 12], partial: '2026-12-02', label: 'Per day', clickable: true } })
    const points = wrapper.findAll('button')
    expect(points.map((p) => p.attributes('tabindex'))).toEqual(['-1', '0'])
    expect(points[1]!.attributes('aria-label')).toBe('2 December: $12 so far')
    ;(points[1]!.element as HTMLElement).focus()
    await points[1]!.trigger('keydown', { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(points[0]!.element)
    expect(wrapper.text()).toContain('1 December: $30')
    await points[0]!.trigger('click')
    expect(wrapper.emitted('select')).toEqual([[0]])
    expect(wrapper.findAll('[data-partial]')).toHaveLength(1)
  })
})

describe('KitColumns and KitMonthLine, unsettled or without a price', () => {
  it('does not name a day still filling as the biggest', () => {
    wrapper = mount(KitColumns, { props: { points: cube.points, series: [30, 90], partial: '2026-12-02', label: 'Per day' } })
    const top = wrapper.findAll('span[aria-hidden="true"]').map((s) => s.text())
    expect(top).toContain('$30')
    expect(top).not.toContain('$90')
  })

  it('says at least for the picked row only when that row has usage with no price', () => {
    const picked = { label: 'Claude', series: [10, 5], colour: 'red' }
    wrapper = mount(KitColumns, { props: { points: cube.points, series: [30, 12], label: 'Per day', atLeast: true, picked: { ...picked, atLeast: true } } })
    expect(wrapper.find('[role="img"]').attributes('aria-label')).toBe('1 December: at least $30, Claude at least $10')
    wrapper.unmount()
    wrapper = mount(KitColumns, { props: { points: cube.points, series: [30, 12], label: 'Per day', atLeast: true, picked } })
    expect(wrapper.find('[role="img"]').attributes('aria-label')).toBe('1 December: at least $30, Claude $10')
  })

  it('dashes the day still filling and centres each day on its dot', () => {
    wrapper = mount(KitMonthLine, { props: { month: '2026-12', days: [10, 10, 5], daysInMonth: 31, partialLast: true } })
    const x = (day: number) => ((day / 31) * 1000).toFixed(1)
    expect(wrapper.find('[data-testid="spent"]').attributes('d')).toMatch(new RegExp(`L${x(2)},[\\d.]+$`))
    expect(wrapper.find('[data-testid="so-far"]').attributes('d')).toMatch(new RegExp(`^M${x(2)},.* L${x(3)},`))
    const grow = wrapper.findAll('figure [role="img"]').map((d) => Number((d.element as HTMLElement).style.flexGrow))
    expect(grow.reduce((a, b) => a + b, 0)).toBe(31)
    expect([grow[0], grow[1], grow.at(-1)]).toEqual([1.5, 1, 0.5])
  })

  it('says at least for last month too', () => {
    wrapper = mount(KitMonthLine, { props: { month: '2026-01', days: [10], daysInMonth: 31, previous: [5, 5], atLeast: true, previousAtLeast: true } })
    expect(wrapper.find('figure').attributes('aria-label')).toBe('At least $10 so far in January, December came to at least $10')
    expect(wrapper.html()).toContain('December by then: at least $5')
  })
})

describe('KitMonthLine', () => {
  it('sizes its axis for the forecast, the budget and last month', () => {
    const g = monthLineGeometry({ days: [10, 10], daysInMonth: 31, partialLast: true, forecast: 155, budget: 100, previous: [400] })
    expect(g.yMax).toBe(400)
    expect(g.ticks.map((t) => t.value)).toEqual([0, 100, 200, 300, 400])
    expect(g.total).toEqual([10, 20])
    expect(g.forecastPath).toContain('L1000.0,')
  })

  it('draws the lines it has and names them', () => {
    wrapper = mount(KitMonthLine, { props: { month: '2026-01', days: [10], daysInMonth: 31, forecast: 310, budget: 200, previous: [5, 5] } })
    for (const id of ['spent', 'forecast', 'budget', 'previous']) expect(wrapper.find(`[data-testid="${id}"]`).exists()).toBe(true)
    expect(wrapper.find('figure').attributes('aria-label')).toBe('$10 so far in January, heading for $310 by month end, budget $200, December came to $10')
    expect(wrapper.find('[data-testid="forecast"]').classes()).toContain('stroke-heading')
  })
})

describe('KitMonthLine, compact ticks', () => {
  it('puts the label of a line at the top of the chart under it, clear of the card\'s figure', () => {
    const under = (budget: number) => {
      const w = mount(KitMonthLine, { props: { month: '2026-12', days: [50], daysInMonth: 31, compact: true, budget, budgetLabel: 'My part' } })
      const label = w.findAll('span').find((s) => s.text().startsWith('My part'))!
      w.unmount()
      return !label.classes().includes('-translate-y-full')
    }
    expect(under(1000)).toBe(true)
    expect(under(20)).toBe(false)
  })
  const ticks = (days: number) => {
    wrapper = mount(KitMonthLine, { props: { month: '2026-12', days: Array(days).fill(1), daysInMonth: 31, compact: true } })
    return wrapper.findAll('.text-carbon-3 span').map((n) => n.text())
  }
  it('marks the 1st, the 15th, today and the last day', () => {
    expect(ticks(23)).toEqual(['1', '15', '23', '31'])
  })
  it('drops a fixed tick that would sit on today', () => {
    expect(ticks(16)).toEqual(['1', '16', '31'])
  })
})

describe('KitDrawer', () => {
  it('is a named dialog that closes on the button or the backdrop', async () => {
    wrapper = mount(KitDrawer, { attachTo: document.body, props: { open: false, title: 'Claims portal' } })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    await wrapper.setProps({ open: true })
    const dialog = document.querySelector('[role="dialog"]')!
    expect(document.getElementById(dialog.getAttribute('aria-labelledby')!)!.textContent).toBe('Claims portal')
    dialog.querySelector('button')!.click()
    document.querySelector<HTMLElement>('[data-testid="kit-drawer-backdrop"]')!.click()
    expect(wrapper.emitted('close')).toHaveLength(2)
  })
})

describe('KitExplorer', () => {
  it('splits one cube, picks the largest row and follows the switch', async () => {
    wrapper = mount(KitExplorer, { props: { cube } })
    expect(wrapper.text()).toContain('with Claims portal picked out')
    expect(wrapper.text()).toContain('Without a project')
    await wrapper.findAll('button').find((b) => b.text() === 'Tool')!.trigger('click')
    expect(wrapper.text()).toContain('Claude')
    expect(wrapper.text()).not.toContain('Claims portal')
    expect(wrapper.html()).toContain('var(--tool-claude)')
  })

  it('says so when there is nothing', () => {
    wrapper = mount(KitExplorer, { props: { cube: { ...cube, cells: [] } } })
    expect(wrapper.text()).toContain('Nothing recorded yet.')
  })
})
