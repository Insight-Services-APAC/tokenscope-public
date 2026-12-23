import { describe, it, expect } from 'vitest'
import { buildAgentSection } from '../../../server/agent-cost/project-agents-section'
import type { ProjectAgentCostResult } from '../../../server/agent-cost/project-agent-cost'

const FOUNDRY = '9a1e0000-0000-4000-8000-0000000000a1'
const MANUAL = '9a1e0000-0000-4000-8000-0000000000a3'
const MAPPING = [{ label: 'development', part: 'build' as const }]
const PROJECT = { code: 'ATLAS', display_name: 'Atlas' }

const agent = (over: Partial<ProjectAgentCostResult> = {}): ProjectAgentCostResult => ({
  days: [
    { day: '2026-10-05', agentId: FOUNDRY, costUsd: 30 },
    { day: '2026-11-05', agentId: FOUNDRY, costUsd: 40 },
  ],
  agents: [{ id: FOUNDRY, kind: 'foundry', name: 'triage', foundryResource: 'acct-one' }],
  deliveredThrough: '2026-11-26',
  firstTaggedDay: '2026-10-03',
  incomplete: [],
  stillFillingDays: [],
  ...over,
})

const base = {
  project: PROJECT,
  today: '2026-11-28',
  people: [
    { month: '2026-10', activity: 'Development', costUsd: 100 },
    { month: '2026-11', activity: null, costUsd: 60 },
  ],
  unpricedMonths: [], lowerBoundMonths: [],
  mapping: MAPPING,
  budgets: new Map([['2026-10', 400], ['2026-11', 400]]),
}

describe('buildAgentSection', () => {
  it('computes the headline from the same figures the bars show, with a budget clause when complete', () => {
    const s = buildAgentSection({ ...base, agent: agent() })
    expect(s.complete).toBe(true)
    expect(s.headline).toBe("Atlas has cost $230 since Oct 2026. $70 of that is its agents’ run cost. That is 29% of the $800 budget for those months.")
    expect(s.months.map((m) => [m.month, m.total_usd])).toEqual([['2026-10', '130.00'], ['2026-11', '100.00']])
    expect(s.months[0]!.build_usd).toBe('100.00')
    expect(s.months[1]!.not_given_usd).toBe('60.00')
    expect(s.this_month.total_usd).toBe('100.00')
  })

  it('draws the current month partial and an undelivered month partial, never as a dip', () => {
    const s = buildAgentSection({
      ...base,
      agent: agent({ incomplete: [{ reason: 'not-delivered', detail: { days: 2, fromDay: '2026-10-30', toDay: '2026-11-28' } }] }),
    })
    expect(s.months.map((m) => m.partial_reason)).toEqual(['undelivered', 'filling'])
  })

  it('shows a manual agent as no per-agent figure, states no budget, and has no total', () => {
    const s = buildAgentSection({
      ...base,
      agent: agent({
        agents: [
          { id: FOUNDRY, kind: 'foundry', name: 'triage', foundryResource: 'acct-one' },
          { id: MANUAL, kind: 'copilot-studio', name: 'Onboarding helper', foundryResource: null },
        ],
        incomplete: [{ reason: 'manual-agent', detail: { agents: [{ name: 'Onboarding helper', kind: 'copilot-studio' }] } }],
      }),
    })
    const manual = s.this_month.agents.find((a) => a.id === MANUAL)!
    expect(manual).toMatchObject({ run_usd: null, no_per_agent_figure: true })
    expect(s.complete).toBe(false)
    expect(s.headline).toContain('incomplete')
    expect(s.headline).not.toContain('budget for those months')
    expect(s.this_month.total_usd).toBeNull()
    expect(s.incomplete[0]).toContain('Onboarding helper: no per-agent figure')
  })

  it('never turns a missing USD figure into $0: all days missing is no figure, some missing is a floor', () => {
    const TWO = '9a1e0000-0000-4000-8000-0000000000a2'
    const s = buildAgentSection({
      ...base,
      agent: agent({
        agents: [
          { id: FOUNDRY, kind: 'foundry', name: 'triage', foundryResource: 'acct-one' },
          { id: TWO, kind: 'foundry', name: 'router', foundryResource: 'acct-two' },
        ],
        days: [
          { day: '2026-11-05', agentId: FOUNDRY, costUsd: 40 },
          { day: '2026-11-06', agentId: FOUNDRY, costUsd: null },
          { day: '2026-11-06', agentId: TWO, costUsd: null },
        ],
        incomplete: [{ reason: 'not-usd', detail: { days: 1 } }],
      }),
    })
    const row = (id: string) => s.this_month.agents.find((a) => a.id === id)!
    expect(row(FOUNDRY)).toMatchObject({ run_usd: '40.00', usd_gap: 'some' })
    expect(row(TWO)).toMatchObject({ run_usd: null, usd_gap: 'all', no_per_agent_figure: false })
  })

  it('people\u2019s usage with no price makes the headline "at least", rounded down, with the reason and no budget status', () => {
    const s = buildAgentSection({ ...base, people: [{ month: '2026-11', activity: null, costUsd: 9.999 }], lowerBoundMonths: ['2026-11'], agent: agent({ days: [] }) })
    expect(s.headline).toBe('Atlas has cost at least $9.99 since Nov 2026, of which $0 is its agents\u2019 run cost. The total is incomplete, so no budget status is shown.')
    expect(s.incomplete).toEqual(['People\u2019s work: some usage has no price yet'])
    expect(s.complete).toBe(false)
    expect(s.this_month).toMatchObject({ people_usd: '9.99', people_lower_bound: true, total_usd: null })
    expect(s.months).toMatchObject([{ month: '2026-11', not_given_usd: '9.99', total_usd: '9.99', lower_bound: true }])
    const firm = buildAgentSection({ ...base, people: [{ month: '2026-11', activity: null, costUsd: 9.999 }], agent: agent({ days: [] }) })
    expect(firm.months).toMatchObject([{ total_usd: '10.00', lower_bound: false }])
  })

  it('with nothing priced the cost is not known, never $0, and the period starts at the month of that usage', () => {
    const s = buildAgentSection({ ...base, people: [{ month: '2026-09', activity: null, costUsd: 0 }], lowerBoundMonths: ['2026-09'], agent: agent({ days: [] }) })
    expect(s.headline).toBe('What Atlas has cost since Sep 2026 is not known yet: it has usage with no price.')
    expect(s.this_month.people_lower_bound).toBe(false)
  })

  it('a run cost that is not delivered is not known, never $0, and one delivered in part is a floor', () => {
    const incomplete = [{ reason: 'not-delivered' as const, detail: { days: 20, fromDay: '2026-11-01', toDay: '2026-11-20' } }]
    const none = buildAgentSection({ ...base, agent: agent({ days: [], incomplete }) })
    expect(none.headline).toBe('Atlas has cost at least $160 since Oct 2026. What its agents cost to run is not known yet. The total is incomplete, so no budget status is shown.')
    expect(none.this_month.agents[0]).toMatchObject({ run_usd: null, usd_gap: 'all' })
    const part = buildAgentSection({ ...base, agent: agent({ incomplete }) })
    expect(part.headline).toContain('of which at least $70 is its agents’ run cost.')
    expect(part.this_month.agents[0]).toMatchObject({ run_usd: '40.00', usd_gap: 'some' })
    const earlier = buildAgentSection({ ...base, agent: agent({ incomplete }), focusMonth: '2026-10' })
    expect(earlier.this_month.agents[0]).toMatchObject({ run_usd: '30.00', usd_gap: 'none' })
  })

  it('"at least" is cut once from the exact amounts, never from rounded ones', () => {
    const incomplete = [{ reason: 'not-delivered' as const, detail: { days: 20, fromDay: '2026-11-01', toDay: '2026-11-20' } }]
    const s = buildAgentSection({ ...base, people: [{ month: '2026-11', activity: null, costUsd: 200.7 }], agent: agent({ days: [{ day: '2026-11-05', agentId: FOUNDRY, costUsd: 0.996 }], incomplete }) })
    expect(s.headline).toContain('Atlas has cost at least $201 since Nov 2026, of which at least $0.99 is')
    expect(s.this_month.agents[0]).toMatchObject({ run_usd: '0.99', usd_gap: 'some' })
    const under = buildAgentSection({ ...base, people: [{ month: '2026-11', activity: null, costUsd: 200.7 }], agent: agent({ days: [], incomplete }) })
    expect(under.headline).toContain('Atlas has cost at least $200 since')
  })

  it('a complete Foundry agent has no gap', () => {
    expect(buildAgentSection({ ...base, agent: agent() }).this_month.agents[0]).toMatchObject({ run_usd: '40.00', usd_gap: 'none' })
  })

  it('labels the first day when the series starts before the first tagged day', () => {
    expect(buildAgentSection({ ...base, agent: agent({ firstTaggedDay: '2026-11-03' }) }).first_day_label).toBe('Agent run cost from 3 Nov 2026')
    expect(buildAgentSection({ ...base, agent: agent({ firstTaggedDay: '2026-10-01' }) }).first_day_label).toBeNull()
  })

  it('carries the two standing notes and puts the Microsoft unpriced months in the incomplete list', () => {
    const s = buildAgentSection({ ...base, unpricedMonths: ['2026-10'], agent: agent() })
    expect(s.notes).toHaveLength(2)
    expect(s.notes[0]).toContain('Marketplace models such as Claude')
    expect(s.notes[1]).toContain('People’s time is not here')
    expect(s.complete).toBe(false)
  })
})
