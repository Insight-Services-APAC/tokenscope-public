// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { computed, defineComponent, h, ref, Suspense, type ComputedRef } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import RecentSpend from '../../../app/components/home/RecentSpend.vue'
import TrendArea from '../../../app/components/charts/TrendArea.vue'
import { stubServerClock } from '../../helpers/server-clock'

vi.mock('../../../app/components/usage/DayPanel.vue', () => ({ default: { template: '<div />' } }))
afterEach(() => vi.unstubAllGlobals())

const SERIES = [
  { day: '2026-08-12', cost_usd: '9.00', tokens: 1 },
  { day: '2026-08-14', cost_usd: '4.00', tokens: 1 },
  { day: '2026-08-15', cost_usd: '17.00', tokens: 1 },
]

async function show(over: Record<string, unknown> = {}, error: unknown = null) {
  stubServerClock('2026-08-15T01:00:00Z')
  const keys: string[] = []
  vi.stubGlobal('useFetch', (_url: string, opts: { query: ComputedRef<{ window: string }> }) => ({
    data: computed(() => {
      keys.push(opts.query.value.window)
      return {
        window_days: Number(opts.query.value.window), total_cost_usd: '30.00', total_tokens: 1, active_days: 3, cost_per_active_day: 10, by_model: [],
        series: SERIES,
        ...over,
      }
    }),
    error: ref(error),
    refresh: async () => {},
  }))
  const w = mount(defineComponent({ render: () => h(Suspense, null, { default: () => h(RecentSpend) }) }), {
    global: {
      components: { ChartsTrendArea: TrendArea },
      stubs: { UiCard: { template: '<div><slot /></div>' }, UiFetchErrorBanner: true, NuxtLink: { template: '<a><slot /></a>' }, ChartsViewSwitch: true, ChartsDayHits: true, ChartsDayTable: true },
    },
  })
  await flushPromises()
  return { w, keys }
}

describe('Home: the daily spend line (issue 1282)', () => {
  it('offers 7, 30 and 90 days, starting at 30, and reads the days chosen', async () => {
    const { w, keys } = await show()
    expect(['7', '30', '90'].map((d) => w.get(`[data-testid="window-${d}"]`).attributes('aria-pressed'))).toEqual(['false', 'true', 'false'])
    await w.get('[data-testid="window-7"]').trigger('click')
    expect(keys.at(-1)).toBe('7')
    expect(w.getComponent(TrendArea).props('windowDays')).toBe(7)
  })

  it('says the total and the average for each active day', async () => {
    const { w } = await show()
    expect(w.get('[data-testid="recent-summary"]').text().replace(/\s+/g, ' ')).toBe('$30.00 in 30 days, about $10.00 on each of 3 active days before today.')
  })

  it('with some of it unpriced, says "at least", gives no average and says what is left out', async () => {
    const { w } = await show({ incomplete: true })
    expect(w.get('[data-testid="recent-summary"]').text()).toBe('At least $30.00 in 30 days.')
    expect(w.get('[data-testid="series-incomplete"]').text()).toContain('no price yet')
    const none = (await show({ incomplete: true, total_cost_usd: '0.00' })).w
    expect(none.get('[data-testid="recent-summary"]').text()).toBe('Your usage in the last 30 days has no price yet.')
    const whole = (await show()).w
    expect(whole.find('[data-testid="series-incomplete"]').exists()).toBe(false)
    expect([w, whole].map((x) => x.find('[data-testid="trend-area-peak"]').exists())).toEqual([false, true])
  })

  it('a read that failed states no amount: the empty default is not $0.00 of spend', async () => {
    const { w } = await show({ total_cost_usd: '0.00', active_days: 0, cost_per_active_day: null, series: [] }, { statusCode: 500 })
    expect(w.text()).not.toContain('$0.00')
    expect(w.find('[data-testid="trend-card"]').exists()).toBe(false)
  })

  it('states no amount before the first read has arrived', async () => {
    const { w } = await show({ placeholder: true, total_cost_usd: '0.00', active_days: 0, cost_per_active_day: null, series: [] })
    expect(w.get('[data-testid="recent-summary"]').text()).toBe('Loading…')
    expect(w.text()).not.toMatch(/\$0\.00|No spend/)
  })

  it('days whose usage has no price are not days with no spend', async () => {
    const { w } = await show({ incomplete: true, total_cost_usd: '0.00', series: [{ day: '2026-08-12', cost_usd: '0.00', tokens: 1 }] })
    expect(w.get('[data-testid="trend-area-empty"]').text()).toBe('The usage on these days has no price yet.')
  })

  it('an average that rounds to nothing is left out', async () => {
    const { w } = await show({ total_cost_usd: '0.01', active_days: 5, cost_per_active_day: '0.00' })
    expect(w.get('[data-testid="recent-summary"]').text().replace(/\s+/g, ' ')).toBe('$0.01 in 30 days.')
  })

  it('with no spend says so, and states no average', async () => {
    const { w } = await show({ total_cost_usd: '0.00', active_days: 0, cost_per_active_day: null, series: [] })
    expect(w.get('[data-testid="recent-summary"]').text().replace(/\s+/g, ' ')).toBe('$0.00 in 30 days.')
    expect(w.get('[data-testid="trend-area-empty"]').text()).toContain('No spend to show for these days.')
  })

  it('offers the same days as a table', async () => {
    const { w } = await show()
    expect(w.find('charts-view-switch-stub').exists()).toBe(true)
  })

  it("ends on the server's last settled UTC day, draws today as partial and never labels it the peak", async () => {
    const { w } = await show()
    expect(w.getComponent(TrendArea).props()).toMatchObject({ endDay: '2026-08-14', partialDay: '2026-08-15' })
    expect(w.get('[data-testid="trend-area-partial"]').attributes('data-partial-day')).toBe('2026-08-15')
    expect(w.get('[data-testid="trend-area-peak"]').text()).toContain('12 Aug $9.00')
  })
})
