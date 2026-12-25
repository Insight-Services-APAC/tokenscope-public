// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import MonthCompare from '../../../app/components/home/MonthCompare.vue'
import TotalStrip from '../../../app/components/usage/TotalStrip.vue'
import { cubeTotal } from '../../../shared/usage/cube'
import { monthChange } from '../../../app/components/usage/month-change'
import type { MyMonthResponse, SpendCube } from '../../../shared/schemas/my-month'

const points = Array.from({ length: 30 }, (_, i) => `2026-03-${String(i + 1).padStart(2, '0')}`)
const cube = {
  axis: 'day', points, partial: '2026-03-30', projects: [], tools: [{ key: 'claude-code', label: 'Claude' }], models: [{ key: 'm', label: 'M' }], kinds: [], people: [],
  cells: points.map((_, i) => [i, -1, 0, 0, -1, -1, 10]), unpriced_tools: [],
} as unknown as SpendCube
const data = { month: '2026-03', is_current: true, today: '2026-03-30', settled_through: '2026-03-29', first_month: '2026-02', cube, previous: { month: '2026-02', days: Array(28).fill(10), at_least: false } } as unknown as MyMonthResponse
const stubs = { KitMonthLine: { props: ['forecast', 'atLeast'], template: '<i data-testid="line" :data-forecast="String(forecast)" :data-floor="String(atLeast)" />' } }
const home = (over: object = {}) => mount(MonthCompare, { props: { data, budget: null, daysInMonth: 31, forecast: 310, atLeast: false, short: false, ...over }, global: { stubs } })

describe('this month against last', () => {
  it('compares no more days than the shorter month has, on Home and on My usage', () => {
    expect(home().get('[data-testid="compared"]').text()).toBe('The same as February by day 28')
    const strip = mount(TotalStrip, { props: { cube, total: cubeTotal(cube), month: data, currentMonth: '2026-03' } })
    expect(strip.get('[data-testid="comparison"]').text()).toBe('The same as February by day 28')
  })

  it('says no change it cannot know when this month is short, and marks the line', () => {
    const w = home({ atLeast: true, short: true })
    expect(w.find('[data-testid="compared"]').exists()).toBe(false)
    expect(w.get('[data-testid="line"]').attributes()).toMatchObject({ 'data-floor': 'true' })
    const strip = mount(TotalStrip, { props: { cube, total: cubeTotal(cube), month: data, currentMonth: '2026-03', short: true } })
    expect(strip.find('[data-testid="comparison"]').exists()).toBe(false)
  })

  it('a month that is only a floor can be more than the last one, never less or the same', () => {
    expect(monthChange(150, 100, 'February', true)).toBe('At least 50% more than February')
    expect(monthChange(101.9, 100, 'February', true)).toBe('At least 1% more than February')
    expect(monthChange(100.6, 100, 'February', true)).toBeNull()
    expect(monthChange(80, 100, 'February', true)).toBeNull()
    expect(monthChange(100, 100, 'February', true)).toBeNull()
    expect(monthChange(80, 100, 'February', false)).toBe('20% less than February')
  })

  it('keeps both when the gap is the same every month, such as an unconnected Copilot organisation', () => {
    const w = home({ atLeast: true })
    expect(w.get('[data-testid="compared"]').text()).toContain('February')
    expect(w.get('[data-testid="line"]').attributes('data-forecast')).not.toBe('null')
    expect(w.get('[data-testid="line"]').attributes('data-floor')).toBe('true')
  })
})
