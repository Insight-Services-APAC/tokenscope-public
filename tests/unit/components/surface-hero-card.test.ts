// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import SurfaceHeroCard from '../../../app/components/reporting/SurfaceHeroCard.vue'
import { buildSurfaceHero } from '../../../app/components/reporting/build-surface-hero'
import type { UsageSurfaceWeeklyCell } from '../../../shared/reports/types'

const FROM = '2026-05-04'
const TO = '2026-06-28'
const TODAY = '2026-06-28'

const cells: UsageSurfaceWeeklyCell[] = [
  { weekStart: '2026-05-04', lane: 'claude', usd: 100 },
  { weekStart: '2026-05-04', lane: 'claude-ai', usd: 40 },
  { weekStart: '2026-05-11', lane: 'claude', usd: 120 },
  { weekStart: '2026-05-11', lane: 'claude-ai', usd: 30 },
  { weekStart: '2026-05-18', lane: 'claude', usd: 90 },
  { weekStart: '2026-06-01', lane: 'copilot', usd: 60 },
]

const built = () => buildSurfaceHero(cells, { from: FROM, to: TO, today: TODAY })

const chartStub = {
  name: 'ChartWeeklyLanes',
  props: ['weeks', 'series', 'shareSeries', 'mode', 'inProgressWeek', 'remainderItems', 'valueFormat'],
  template: '<div data-testid="weekly-lanes-stub" :data-mode="mode" :data-has-share="shareSeries ? \'yes\' : \'no\'" />',
}
const global = { stubs: { ChartWeeklyLanes: chartStub, UiCard: { template: '<div><slot /></div>' } } }

describe('SurfaceHeroCard — one panel, not two', () => {
  it('asks the chart for the $ panel ONLY, and hands it no share series', () => {
    const w = mount(SurfaceHeroCard, { props: { built: built() }, global })
    const chart = w.find('[data-testid="weekly-lanes-stub"]')
    expect(chart.exists()).toBe(true)
    expect(chart.attributes('data-mode')).toBe('usd')
    expect(chart.attributes('data-has-share')).toBe('no')
  })

  it('carries its OWN totals legend — every lane in the bars, with its dollars', () => {
    const w = mount(SurfaceHeroCard, { props: { built: built() }, global })
    const legend = w.find('[data-testid="surface-hero-totals-legend"]')
    expect(legend.exists()).toBe(true)
    expect(w.find('[data-testid="surface-hero-totals-bar"]').exists()).toBe(true)

    const b = built()
    expect(b.donut.slices.reduce((a, s) => a + s.value, 0)).toBeCloseTo(b.donut.totalUsd, 6)

    const text = legend.text()
    expect(text).toContain('Claude Code')
    expect(text).toContain('$310.00')
    expect(text).toContain('Claude Chat')
    expect(text).toContain('$70.00')
    expect(text).toContain('$60.00')
  })

  it('renders no totals bar when there is nothing to compose', () => {
    const empty = buildSurfaceHero([], { from: FROM, to: TO, today: TODAY })
    const w = mount(SurfaceHeroCard, { props: { built: empty }, global })
    expect(w.find('[data-testid="surface-hero-totals-bar"]').exists()).toBe(false)
    expect(w.find('[data-testid="surface-hero-empty"]').exists()).toBe(true)
  })

  it('renders no trailing caveat and no encoding commentary', () => {
    const w = mount(SurfaceHeroCard, { props: { built: built() }, global })
    expect(w.find('[data-testid="surface-hero-caveat"]').exists()).toBe(false)
    expect(w.find('[data-testid="surface-hero-partial-note"]').exists()).toBe(false)
    const text = w.text()
    expect(text).not.toContain('rendered lighter')
    expect(text).not.toContain("named in this band's header")
    expect(text).not.toContain('the same lane as the KPIs above')
    expect(w.find('[data-testid="surface-hero-basis"]').text()).toContain('attributed usage')
  })
})
