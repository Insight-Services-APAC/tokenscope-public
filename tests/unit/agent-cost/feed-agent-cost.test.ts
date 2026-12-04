import { describe, it, expect } from 'vitest'
import { toFeedAgentCost, toFeedAgentCoverage } from '../../../server/agent-cost/feed-agent-cost'
import type { ProjectAgentCostResult } from '../../../server/agent-cost/project-agent-cost'

const base: ProjectAgentCostResult = { days: [], agents: [], deliveredThrough: null, firstTaggedDay: null, incomplete: [], stillFillingDays: [] }

describe('toFeedAgentCost', () => {
  it('has nothing to say for a project with no agent facts', () => {
    expect(toFeedAgentCost(base)).toBeNull()
  })

  it('shapes a USD day as a string and an unpriced day as null and incomplete', () => {
    const r = toFeedAgentCost({
      ...base,
      agents: [{ id: 'a', kind: 'foundry', name: 'triage', foundryResource: 'acct' }],
      days: [
        { day: '2026-05-01', agentId: 'a', costUsd: 1.5 },
        { day: '2026-05-02', agentId: 'a', costUsd: null },
      ],
    })!
    expect(r.rows.map((x) => [x.cost_usd, x.incomplete, x.kind_of_work])).toEqual([
      ['1.500000', false, null],
      [null, true, null],
    ])
  })

  it('never emits a row for a manual agent, but keeps its incomplete reason', () => {
    const r = toFeedAgentCost({
      ...base,
      agents: [{ id: 'm', kind: 'copilot-studio', name: 'bot', foundryResource: null }],
      days: [{ day: '2026-05-01', agentId: 'm', costUsd: 9 }],
      incomplete: [{ reason: 'manual-agent', detail: { agents: [{ name: 'bot', kind: 'copilot-studio' }] } }],
    })!
    expect(r.rows).toEqual([])
    expect(r.incomplete).toHaveLength(1)
  })

  it('states coverage even when there is nothing else to say', () => {
    const r = { ...base, deliveredThrough: '2026-05-20', stillFillingDays: ['2026-05-21', '2026-05-22'] }
    expect(toFeedAgentCost(r)).toBeNull()
    expect(toFeedAgentCoverage(r)).toEqual({ delivered_through: '2026-05-20', still_filling_days: ['2026-05-21', '2026-05-22'], incomplete: false })
    expect(toFeedAgentCoverage({ ...r, incomplete: [{ reason: 'not-usd', detail: { days: 1 } }] }).incomplete).toBe(true)
  })
})
