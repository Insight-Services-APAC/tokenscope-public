// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { chartOf } from '../../../server/usage/me-usage-spend'

const row = (day: string, usd: number, extra: object = {}) => ({
  key: day, label: day, dims: { day, model: 'm' }, usd, tokens: 1, interactions: 0, measured: true, unpricedTokens: 0, unpricedRecords: 0, gaps: [], sources: [], ...extra,
})
const part = (day: string, usd: number, unpriced: boolean) => ({ ...row(day, usd), credits: 0, unpricedCredits: 0, unpriced })

describe('the daily chart', () => {
  const read = {
    rows: [
      { ...part('codex', 5.009, true), tool: 'codex', names: ['codex'], models: [], days: [part('2026-12-01', 5.009, true), part('2026-12-02', 0, false)] },
      { ...part('claude', 100.53, false), tool: 'claude', names: ['claude-code'], models: [], days: [part('2026-12-01', 50.26, false), part('2026-12-02', 50.269, false)] },
    ],
    days: [row('2026-12-01', 55.269), row('2026-12-02', 50.269)],
    series: [row('2026-12-01', 55.269), row('2026-12-02', 50.269)],
    models: [],
    totalUsd: 105.538,
    floor: { archivedThrough: null, windowReachesBelow: false },
  }
  const chart = chartOf(read as unknown as Parameters<typeof chartOf>[0])

  it('rounds a day with some usage unpriced down, as the opened day does, and any other day to the nearest cent', () => {
    expect(chart.series.map((d) => d.cost_usd)).toEqual(['55.26', '50.27'])
    expect(chart.unpriced).toBe(true)
  })

  it('cuts the models and the window from the same cents', () => {
    expect(chart.seriesByModel.map((d) => d.cost_usd)).toEqual(['55.26', '50.27'])
    expect(chart.byModel.map((m) => m.cost_usd)).toEqual(['105.53'])
    expect(chart.windowUsd).toBe('105.53')
  })
})
