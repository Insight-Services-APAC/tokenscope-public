import { describe, it, expect } from 'vitest'
import { buildOutlook, resolveOutlookFrame, partsOf, type OutlookReads } from '../../../server/projects/outlook'
import { agentIncompleteWords, combinedIncompleteNote, dayRangeWords } from '../../../shared/agent-cost/incomplete-words'
import { agentFillingEstimateUsd } from '../../../server/agent-cost/project-agent-cost'
import { agentCheckWindow, dropDeliveryGap } from '../../../server/agent-cost/project-agent-totals'
import type { AgentPartMappingRow } from '../../../shared/agent-cost/types'

const PROJECT = { id: '9a1e0000-0000-4000-8000-000000000001', code: 'ATLAS', display_name: 'Atlas migration' }
const MAPPING: AgentPartMappingRow[] = [
  { label: 'Development', part: 'build' },
  { label: 'Support and operations', part: 'support' },
  { label: 'Custom thing', part: null },
]
const FACTS = { createdDay: '2026-07-01', endDay: '2026-07-31', firstSpendDay: null, ended: false }

function build(over: Partial<OutlookReads>, daily: Record<string, number>) {
  return buildOutlook({
    project: PROJECT,
    facts: FACTS,
    frame: resolveOutlookFrame(FACTS, '2026-07-11'),
    today: '2026-07-11',
    settledThrough: '2026-07-10',
    reads: { daily: new Map(Object.entries(daily)), budgetUsd: 1000, kinds: [], tools: [], dollarsIncomplete: null, ...over },
    pending: null,
  })
}

describe('outlook with agent run cost', () => {
  const kinds = [
    { activity: 'development', costUsd: 100 },
    { activity: 'Support and operations', costUsd: 50 },
    { activity: 'Custom thing', costUsd: 20 },
    { activity: 'free text', costUsd: 5 },
    { activity: null, costUsd: 25 },
  ]
  const agent = { runUsd: 200, linked: 1, mapping: MAPPING }

  it('adds up the parts to the total, with unmapped and missing kinds in "kind of work not given"', () => {
    const o = build({ kinds, agent }, { '2026-07-02': 400 })
    const by = Object.fromEntries(o.parts!.map((p) => [p.part, Number(p.cost_usd)]))
    expect(by).toEqual({ build: 100, support: 50, run: 200, 'not-given': 50 })
    expect(o.parts!.reduce((n, p) => n + Number(p.cost_usd), 0)).toBe(Number(o.used_usd))
    expect(o.agents_linked).toBe(1)
    expect(partsOf(kinds, agent).map((p) => p.label)).toEqual(['Building and changing', 'Supporting and running', "Agents' run cost", 'Kind of work not given'])
  })

  it('forecasts from every part, the agents included', () => {
    const people = build({}, { '2026-07-01': 10, '2026-07-02': 10 })
    const both = build({}, { '2026-07-01': 110, '2026-07-02': 110 })
    expect(Number(both.forecast_end_usd)).toBeGreaterThan(Number(people.forecast_end_usd))
    expect(both.used_usd).toBe('220.00')
  })

  it('leaves parts out when no agent is linked', () => {
    const o = build({ kinds }, { '2026-07-02': 205 })
    expect(o.parts).toBeUndefined()
    expect(o.agents_linked).toBeUndefined()
  })

  it('states no budget status, forecast or verdict when the total is incomplete, and says what is missing', () => {
    const reasons = ['agent run cost not delivered yet for 9–10 Jul']
    const o = build({ kinds, agent, dollarsIncomplete: reasons[0]!, agentIncomplete: true, incompleteReasons: reasons }, { '2026-07-02': 400, '2026-07-03': 400 })
    expect(o.used_pct).toBeNull()
    expect(o.forecast_end_usd).toBeNull()
    expect(o.chart.forecast).toBeNull()
    expect(o.chart.pace_end_usd).toBeNull()
    expect(o.sentence).toContain('at least $800')
    expect(o.sentence).toContain('incomplete')
    expect(o.sentence).not.toMatch(/used \d+%|over the|budget\.$/)
    expect(o.incomplete_reasons).toEqual(reasons)
  })

  it('states no budget status, pace or forecast for an unpriced Microsoft 365 month (rule D11), and keeps the note', () => {
    const note = 'dollars incomplete: no credit price for 2026-06'
    const o = build({ dollarsIncomplete: note }, { '2026-07-02': 100 })
    expect(o.dollars_incomplete).toBe(note)
    expect(o.used_pct).toBeNull()
    expect(o.forecast_end_usd).toBeNull()
    expect(o.chart.forecast).toBeNull()
    expect(o.chart.pace_end_usd).toBeNull()
    expect(o.sentence).toContain('at least $100')
    expect(o.sentence).toContain('no budget status or forecast is shown')
    expect(o.incomplete_reasons).toBeUndefined()
  })
})

describe('agent incompleteness words', () => {
  it('names each gap in plain words', () => {
    expect(
      agentIncompleteWords([
        { reason: 'manual-agent', detail: { agents: [{ name: 'Onboarding helper', kind: 'copilot-studio' }] } },
        { reason: 'not-delivered', detail: { days: 2, fromDay: '2026-11-27', toDay: '2026-11-28' } },
        { reason: 'not-usd', detail: { days: 3 } },
      ]),
    ).toEqual([
      'Onboarding helper: no per-agent figure. Microsoft does not report run cost per agent for Copilot Studio agents.',
      'agent run cost not delivered yet for 27–28 Nov',
      'agent run cost not in US dollars for 3 days',
    ])
  })

  it('writes day ranges across months and years', () => {
    expect(dayRangeWords('2026-11-30', '2026-12-02')).toBe('30 Nov to 2 Dec')
    expect(dayRangeWords('2026-12-30', '2027-01-02')).toBe('30 Dec 2026 to 2 Jan 2027')
    expect(dayRangeWords('2026-11-27', '2026-11-27')).toBe('27 Nov')
  })

  it('joins with the Microsoft note and returns null when nothing is missing', () => {
    expect(combinedIncompleteNote(null, [])).toBeNull()
    expect(combinedIncompleteNote('dollars incomplete: no credit price for 2026-10', [{ reason: 'not-usd', detail: { days: 1 } }])).toBe(
      'dollars incomplete: no credit price for 2026-10; agent run cost not in US dollars for 1 day',
    )
  })
})

describe('agent check window', () => {
  it('ends at the settled day, never at today', () => {
    expect(agentCheckWindow('2026-11-01', '2026-11-28', '2026-11-27')).toEqual({ toDay: '2026-11-27', skipDelivery: false })
  })
  it('on the first of a month, keeps the real cutoff (before the window) and skips the delivery check', () => {
    const w = agentCheckWindow('2026-12-01', '2026-12-01', '2026-11-30')
    expect(w).toEqual({ toDay: '2026-11-30', skipDelivery: true })
    expect(dropDeliveryGap([{ reason: 'not-delivered', detail: { days: 1, fromDay: '2026-12-01', toDay: '2026-12-01' } }], w.skipDelivery)).toEqual([])
  })
})

describe('agentFillingEstimateUsd', () => {
  const daily = new Map([['2026-07-05', 10], ['2026-07-06', 10], ['2026-07-07', 10], ['2026-07-08', 10]])
  const args = { daily, stillFilling: ['2026-07-09', '2026-07-10'], deliveredThrough: '2026-07-08', firstTaggedDay: '2026-07-01', frameFrom: '2026-07-01', frameThrough: '2026-07-11', settledDay: '2026-07-10' }

  it('estimates each empty still-filling day at the mean of the 8 delivered days (5 a day), so two days add 10', () => {
    expect(agentFillingEstimateUsd(args)).toBeCloseTo(10)
  })
  it('is zero with nothing delivered, nothing filling, or a pace window with no days', () => {
    expect(agentFillingEstimateUsd({ ...args, deliveredThrough: null })).toBe(0)
    expect(agentFillingEstimateUsd({ ...args, stillFilling: [] })).toBe(0)
    expect(agentFillingEstimateUsd({ ...args, firstTaggedDay: '2026-07-20' })).toBe(0)
  })
  it('equals what the outlook forecast adds for the same filling days', () => {
    const day = (n: number) => `2026-07-${String(n).padStart(2, '0')}`
    const dly: Record<string, number> = {}
    for (let n = 1; n <= 8; n++) dly[day(n)] = 6
    dly[day(9)] = 2
    const agentDaily = new Map(Object.entries(dly))
    const withFilling = build(
      { agent: { runUsd: 50, linked: 1, mapping: MAPPING, daily: agentDaily, deliveredThrough: '2026-07-08', firstTaggedDay: '2026-07-01', stillFilling: [day(9), day(10)] } },
      {},
    )
    const without = build(
      { agent: { runUsd: 50, linked: 1, mapping: MAPPING, daily: agentDaily, deliveredThrough: '2026-07-08', firstTaggedDay: '2026-07-01', stillFilling: [] } },
      {},
    )
    const est = agentFillingEstimateUsd({ daily: agentDaily, stillFilling: [day(9), day(10)], deliveredThrough: '2026-07-08', firstTaggedDay: '2026-07-01', frameFrom: '2026-07-01', frameThrough: '2026-07-11', settledDay: '2026-07-10' })
    expect(est).toBeCloseTo(4 + 6)
    expect(Number(withFilling.forecast_end_usd) - Number(without.forecast_end_usd)).toBeCloseTo(est, 1)
  })
})
