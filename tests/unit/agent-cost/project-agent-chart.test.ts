import { describe, it, expect } from 'vitest'
import { agentCostThrough, projectAgentChart } from '../../../server/agent-cost/project-agent-chart'
import type { ProjectAgentTotals } from '../../../server/agent-cost/project-agent-totals'

const totals = (daily: Map<string, number>): ProjectAgentTotals => ({
  costUsd: [...daily.values()].reduce((a, b) => a + b, 0),
  agentCount: 1,
  daily,
  incomplete: [],
  stillFillingDays: [],
  deliveredThrough: '2026-08-31',
  firstTaggedDay: '2026-08-01',
})

describe('projectAgentChart daily precision', () => {
  it('keeps small daily spend: 31 days at $0.004 do not chart as flat zero', () => {
    const daily = new Map<string, number>()
    for (let d = 1; d <= 31; d++) daily.set(`2026-08-${String(d).padStart(2, '0')}`, 0.004)
    const chart = projectAgentChart(totals(daily), { fromDay: '2026-08-01', throughDay: '2026-08-31', today: '2026-09-02' })
    expect(chart.daily).toHaveLength(31)
    expect(chart.daily.every((d) => Number(d.cost_usd) > 0)).toBe(true)
    expect(chart.daily[0]!.cost_usd).toBe('0.0040')
    expect(chart.cost_usd).toBe('0.12')
  })
})

describe('agentCostThrough', () => {
  it('sums the days up to and including the cutoff day only', () => {
    const daily = new Map([['2026-08-04', 10], ['2026-08-05', 20], ['2026-08-09', 40]])
    expect(agentCostThrough(daily, '2026-08-05')).toBe(30)
    expect(agentCostThrough(daily, '2026-08-03')).toBe(0)
  })
})
