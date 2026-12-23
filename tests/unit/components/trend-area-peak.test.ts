// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import TrendArea from '../../../app/components/charts/TrendArea.vue'

const series = [
  { day: '2026-07-01', cost_usd: '2.00' },
  { day: '2026-07-02', cost_usd: '9.00' },
  { day: '2026-07-04', cost_usd: '50.00' },
]
const chart = (props: Record<string, unknown> = {}) =>
  mount(TrendArea, {
    props: { series, windowDays: 3, endDay: '2026-07-03', partialDay: '2026-07-04', peakLabel: true, selectable: true, ...props },
    global: { stubs: { ChartsViewSwitch: true, ChartsDayHits: true, ChartsDayTable: true } },
  })

describe('TrendArea: the highest settled day', () => {
  it('labels the highest settled day, never the day still filling', () => {
    expect(chart().get('[data-testid="trend-area-peak"]').text()).toBe('2 Jul $9.00, open this day')
  })
  it('says the axis ends on a day so far', () => {
    expect(chart().text()).toContain('4 Jul, so far')
  })
  it('has no label unless asked, nor with nothing to label', () => {
    expect(chart({ peakLabel: false }).find('[data-testid="trend-area-peak"]').exists()).toBe(false)
    expect(chart({ series: [] }).find('[data-testid="trend-area-peak"]').exists()).toBe(false)
  })
})
