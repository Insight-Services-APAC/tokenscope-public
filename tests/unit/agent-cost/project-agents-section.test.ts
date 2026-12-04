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
  unpricedMonths: [],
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
