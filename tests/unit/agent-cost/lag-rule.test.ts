import { describe, it, expect } from 'vitest'
import { AGENT_COST_LAG_DAYS, agentIncompleteOf, agentStillFillingDays } from '../../../server/agent-cost/project-agent-cost'
import { buildOutlook, resolveOutlookFrame } from '../../../server/projects/outlook'
import { buildAgentSection } from '../../../server/agent-cost/project-agents-section'

const SETTLED = '2026-11-28'
const span = [{ a: '2026-11-01', b: SETTLED }]
const rule = (deliveredThrough: string | null) => ({
  agents: [{ name: 'triage', kind: 'foundry' as const }],
  foundrySpans: span,
  deliveredThrough,
  firstTaggedDay: '2026-11-01',
  noUsdDays: 0,
  settledThrough: SETTLED,
})

describe('the two-day lag allowance', () => {
  it('is two days', () => {
    expect(AGENT_COST_LAG_DAYS).toBe(2)
  })

  it('treats yesterday and the day before as still filling, not incomplete', () => {
    expect(agentIncompleteOf(rule('2026-11-26'))).toEqual([])
    expect(agentStillFillingDays(rule('2026-11-26'))).toEqual(['2026-11-27', '2026-11-28'])
    expect(agentIncompleteOf(rule('2026-11-27'))).toEqual([])
    expect(agentStillFillingDays(rule('2026-11-27'))).toEqual(['2026-11-28'])
  })

  it('makes the project incomplete for an undelivered day three days back, and clears it once delivered_through passes it', () => {
    const late = agentIncompleteOf(rule('2026-11-25'))
    expect(late).toEqual([{ reason: 'not-delivered', detail: { days: 1, fromDay: '2026-11-26', toDay: '2026-11-26' } }])
    expect(agentIncompleteOf(rule('2026-11-23'))).toEqual([{ reason: 'not-delivered', detail: { days: 3, fromDay: '2026-11-24', toDay: '2026-11-26' } }])
    expect(agentIncompleteOf(rule('2026-11-26'))).toEqual([])
  })

  it('never counts a day before the first tagged day', () => {
    expect(agentIncompleteOf({ ...rule(null), firstTaggedDay: '2026-11-27' })).toEqual([])
    expect(agentIncompleteOf({ ...rule(null), firstTaggedDay: '2026-11-20' })).toEqual([
      { reason: 'not-delivered', detail: { days: 7, fromDay: '2026-11-20', toDay: '2026-11-26' } },
    ])
  })
})

describe('the agent part of the pace', () => {
  const FACTS = { createdDay: '2026-07-01', endDay: '2026-07-31', firstSpendDay: null, ended: false }
  const agentDays = (extra: Record<string, number> = {}) =>
    new Map<string, number>([...[1, 2, 3, 4, 5, 6, 7, 8].map((d) => [`2026-07-0${d}`, 10] as [string, number]), ...Object.entries(extra)])
  const people = new Map(Array.from({ length: 10 }, (_, i) => [`2026-07-${String(i + 1).padStart(2, '0')}`, 5] as [string, number]))
  const build = (stillFilling: string[]) =>
    buildOutlook({
      project: { id: '9a1e0000-0000-4000-8000-000000000001', code: 'A', display_name: 'A' },
      facts: FACTS,
      frame: resolveOutlookFrame(FACTS, '2026-07-11'),
      today: '2026-07-11',
      settledThrough: '2026-07-10',
      reads: {
        daily: people,
        budgetUsd: 1000,
        kinds: [],
        tools: [],
        dollarsIncomplete: null,
        agent: { runUsd: 80, linked: 1, mapping: [], daily: agentDays(), deliveredThrough: '2026-07-08', firstTaggedDay: '2026-07-01', stillFilling },
      },
      pending: null,
    })

  it('comes from the agent days that were delivered, and estimates the days still filling at that pace', () => {
    const o = build(['2026-07-09', '2026-07-10'])
    expect(o.used_usd).toBe('130.00')
    expect(o.forecast_end_usd).toBe('450.00')
  })

  it('draws the days still filling partial on the chart and lists them', () => {
    const o = build(['2026-07-09', '2026-07-10'])
    expect(o.chart.actual.filter((p) => p.partial).map((p) => p.x)).toEqual([9, 10, 11])
    expect(o.agent_still_filling).toEqual(['2026-07-09', '2026-07-10'])
  })
})

describe('the agents section and a late day', () => {
  it('draws a past month partial when its last days are still filling', () => {
    const s = buildAgentSection({
      project: { code: 'A', display_name: 'A' },
      today: '2026-12-01',
      people: [{ month: '2026-11', activity: null, costUsd: 10 }],
      unpricedMonths: [], lowerBoundMonths: [],
      mapping: [],
      budgets: new Map(),
      agent: {
        days: [{ day: '2026-11-05', agentId: '9a1e0000-0000-4000-8000-0000000000a1', costUsd: 5 }],
        agents: [{ id: '9a1e0000-0000-4000-8000-0000000000a1', kind: 'foundry', name: 'x', foundryResource: 'r' }],
        deliveredThrough: '2026-11-28',
        firstTaggedDay: '2026-11-01',
        incomplete: [],
        stillFillingDays: ['2026-11-29', '2026-11-30'],
      },
    })
    expect(s.complete).toBe(true)
    expect(s.months.find((m) => m.month === '2026-11')?.partial_reason).toBe('filling')
    expect(s.still_filling_days).toEqual(['2026-11-29', '2026-11-30'])
  })
})
