// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import OutlookChart from '../../../app/components/projects/OutlookChart.vue'
import type { OutlookChart as OutlookChartData } from '../../../shared/schemas/project-outlook'

const chart = (day: number) =>
  ({
    frame_kind: 'month',
    days_total: 31,
    actual: [{ x: 0, usd: 50, partial: false }, { x: day, usd: 12_412, partial: false }],
    pace_end_usd: 20_000,
    forecast: null,
    budget_usd: 20_000,
    labels: { start: 'Dec 1', today: 'today', end: 'month end, Dec 31' },
    aria_label: 'Spend path',
    table: [],
  }) as unknown as OutlookChartData

afterEach(() => vi.unstubAllGlobals())

async function at(width: number, day = 23, budget = 20_000, wide = false) {
  let tell: (e: Array<{ contentRect: { width: number } }>) => void = () => {}
  vi.stubGlobal('ResizeObserver', class {
    constructor(cb: typeof tell) { tell = cb }
    observe() {}
    disconnect() {}
  })
  const w = mount(OutlookChart, { props: { chart: { ...chart(day), budget_usd: budget, pace_end_usd: budget }, usedUsd: '12412.00', budgetUsd: `${budget}.00`, lowerBound: true, wide } })
  tell([{ contentRect: { width } }])
  await nextTick()
  const today = w.get('[data-testid="outlook-today"]')
  const budgetText = w.get('[data-testid="outlook-flat-budget"]')
  return { apart: Math.abs(Number(budgetText.attributes('y')) - Number(today.attributes('y'))), box: w.get('svg[role="img"]').attributes('viewBox'), side: today.attributes('text-anchor'), x: Number(today.attributes('x')), wide: today.text().length * 6.6 }
}

describe('OutlookChart on a narrow screen', () => {
  it('is drawn at the width it has, so its text keeps its size on a phone', async () => {
    expect((await at(308)).box).toBe('0 0 308 280')
  })

  it('keeps its drawing size on a desktop', async () => {
    expect((await at(1100)).box).toBe('0 0 560 280')
    expect((await at(1100, 23, 20_000, true)).box).toBe('0 0 1100 280')
  })

  it('the budget\'s label keeps clear of today\'s, and stays over its line where there is room', async () => {
    expect((await at(280, 23, 19_000)).apart).toBeGreaterThanOrEqual(15)
    expect((await at(1100, 30, 19_000)).apart).toBeLessThan(15)
  })

  it.each([2, 12, 16, 23, 30])('today\'s label is inside a phone-wide chart on day %i', async (day) => {
    const { side, x, wide } = await at(308, day)
    expect(side === 'end' ? x - wide : x).toBeGreaterThanOrEqual(0)
    expect(side === 'end' ? x : x + wide).toBeLessThanOrEqual(308)
  })
})
