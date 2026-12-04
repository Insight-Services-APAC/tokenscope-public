// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import ChartTrend from '../../../app/components/reporting/charts/ChartTrend.client.vue'

interface EchSeries {
  name?: string
  data?: Array<number | null>
  lineStyle?: { width?: number; opacity?: number; type?: string }
  connectNulls?: boolean
}

const VChartStub = {
  name: 'VChart',
  props: ['option'],
  template: '<div data-testid="vchart" />',
}

const global = {
  stubs: {
    ClientOnly: { template: '<div><slot /></div>' },
    VChart: VChartStub,
  },
}

const days = Array.from({ length: 14 }, (_, i) => {
  const d = String(i + 1).padStart(2, '0')
  return { x: `2026-07-${d}`, y: i % 7 < 5 ? 100 : 0 }
})

function mountTrend(props: Record<string, unknown>) {
  return mount(ChartTrend, { props, global })
}

function optionOf(props: Record<string, unknown>): { series: EchSeries[] } {
  return mountTrend(props).findComponent(VChartStub).props('option') as { series: EchSeries[] }
}

const SERIES = [{ name: 'Claude Code', key: 'claude-code', data: days }]

describe('ChartTrend trailing mean', () => {
  it('draws NOTHING extra, and keeps the daily line at full weight, when off', () => {
    const { series } = optionOf({ series: SERIES })
    expect(series).toHaveLength(1)
    expect(series[0]!.lineStyle?.width).toBe(2)
    expect(series[0]!.lineStyle?.opacity).toBeUndefined()
  })

  it('adds a bold mean line and DEMOTES the daily one to a faint hairline', () => {
    const { series } = optionOf({ series: SERIES, trailingMeanDays: 7 })
    expect(series).toHaveLength(2)
    const [daily, mean] = series
    expect(daily!.lineStyle?.width).toBe(1)
    expect(daily!.lineStyle!.opacity!).toBeLessThan(0.5)
    expect(mean!.lineStyle!.width!).toBeGreaterThan(daily!.lineStyle!.width!)
    expect(mean!.data!.slice(0, 6)).toEqual([null, null, null, null, null, null])
    expect(mean!.data![6]).toBeCloseTo(500 / 7, 10)
    expect(mean!.data![13]).toBeCloseTo(500 / 7, 10)
  })

  it('names the mean the SAME as its series, so neither legend nor tooltip doubles', () => {
    const { series } = optionOf({ series: SERIES, trailingMeanDays: 7 })
    expect(series.map((s) => s.name)).toEqual(['Claude Code', 'Claude Code'])
  })

  it('stops the mean at the forecast boundary rather than averaging the projection', () => {
    const { series } = optionOf({
      series: SERIES,
      trailingMeanDays: 7,
      forecastFrom: '2026-07-11',
    })
    const mean = series[series.length - 1]!
    expect(mean.data![9]).not.toBeNull()
    expect(mean.data!.slice(10)).toEqual([null, null, null, null])
  })

  it('is IGNORED in stacked mode, and does not demote the daily line there either', () => {
    const { series } = optionOf({ series: SERIES, trailingMeanDays: 7, stacked: true })
    expect(series).toHaveLength(1)
    expect(series[0]!.lineStyle?.width).toBe(2)
  })

  it('leaves a TOO-SHORT window alone entirely — no bold line, no faded daily one', () => {
    const short = days.slice(0, 5)
    const w = mountTrend({
      series: [{ name: 'Claude Code', key: 'claude-code', data: short }],
      trailingMeanDays: 7,
    })
    const { series } = w.findComponent(VChartStub).props('option') as { series: EchSeries[] }
    expect(series).toHaveLength(1)
    expect(series[0]!.lineStyle?.width).toBe(2)
    expect(series[0]!.lineStyle?.opacity).toBeUndefined()
    expect(w.find('[data-testid="chart-trend-mean-key"]').exists()).toBe(false)
  })

  it('prints the key for the two strokes ONLY when a mean is on screen', () => {
    const drawn = mountTrend({ series: SERIES, trailingMeanDays: 7 })
    expect(drawn.find('[data-testid="chart-trend-mean-key"]').text()).toContain(
      'bold = 7-day mean',
    )
    const off = mountTrend({ series: SERIES })
    expect(off.find('[data-testid="chart-trend-mean-key"]').exists()).toBe(false)
    const stacked = mountTrend({ series: SERIES, trailingMeanDays: 7, stacked: true })
    expect(stacked.find('[data-testid="chart-trend-mean-key"]').exists()).toBe(false)
  })

  it('prefers a caller-supplied mean over its own, for a ratio series', () => {
    const supplied = days.map((d) => ({ x: d.x, y: 42 }))
    const { series } = optionOf({
      series: [{ ...SERIES[0]!, mean: supplied }],
      trailingMeanDays: 7,
    })
    const mean = series[series.length - 1]!
    expect(mean.data).toEqual(days.map(() => 42))
    expect(mean.connectNulls).toBe(true)
  })
})
