import { describe, it, expect } from 'vitest'
import { buildAgentSection } from '../../../server/agent-cost/project-agents-section'
import type { ProjectAgentCostResult } from '../../../server/agent-cost/project-agent-cost'

const FOUNDRY = '9a1e0000-0000-4000-8000-0000000000a1'
const MAPPING = [{ label: 'development', part: 'build' as const }]

const agent = (extra: ProjectAgentCostResult['days'] = []): ProjectAgentCostResult => ({
  days: [{ day: '2026-10-05', agentId: FOUNDRY, costUsd: 30 }, { day: '2026-11-05', agentId: FOUNDRY, costUsd: 40 }, ...extra],
  agents: [{ id: FOUNDRY, kind: 'foundry', name: 'triage', foundryResource: 'acct-one' }],
  deliveredThrough: '2026-11-26',
  firstTaggedDay: '2026-10-03',
  incomplete: [],
  stillFillingDays: [],
})

const base = {
  project: { code: 'ATLAS', display_name: 'Atlas' },
  today: '2026-11-28',
  people: [
    { month: '2026-10', activity: 'Development', costUsd: 100 },
    { month: '2026-11', activity: null, costUsd: 60 },
  ],
  unpricedMonths: [], lowerBoundMonths: [],
  mapping: MAPPING,
  budgets: new Map([['2026-10', 400], ['2026-11', 400]]),
}

describe('buildAgentSection follows the page month', () => {
  it('shows October for month 2026-10', () => {
    const s = buildAgentSection({ ...base, focusMonth: '2026-10', agent: agent() })
    expect(s.this_month).toMatchObject({ label: 'Oct 2026', people_usd: '100.00', total_usd: '130.00' })
    expect(s.this_month.agents[0]).toMatchObject({ run_usd: '30.00' })
  })

  it('shows this month with no month, a null, a future month or junk', () => {
    for (const m of [undefined, null, '2027-01', 'junk']) {
      expect(buildAgentSection({ ...base, focusMonth: m, agent: agent() }).this_month).toMatchObject({ label: 'Nov 2026', people_usd: '60.00', total_usd: '100.00' })
    }
  })
})
