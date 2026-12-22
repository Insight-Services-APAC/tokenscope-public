// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { foundryAccountName, shortResourceIds } from '../../../shared/agent-cost/types'
import { toFeedAgentCost } from '../../../server/agent-cost/feed-agent-cost'

const FULL = '/subscriptions/9a1e0000-0000-4000-8000-000000000001/resourcegroups/rg-claims/providers/microsoft.cognitiveservices/accounts/foundry-claims-prod'

describe('foundryAccountName', () => {
  it.each([
    [FULL, 'foundry-claims-prod'],
    [`${FULL}/`, 'foundry-claims-prod'],
    [`  ${FULL}//  `, 'foundry-claims-prod'],
    ['acct-one', 'acct-one'],
    ['not a path', 'not a path'],
  ])('%s -> %s', (id, name) => {
    expect(foundryAccountName(id)).toBe(name)
  })

  it.each([
    [''],
    ['   '],
    ['/'],
    [null],
    [undefined],
    ['/subscriptions/9a1e0000-0000-4000-8000-000000000001'],
    ['/subscriptions/9a1e0000-0000-4000-8000-000000000001/resourceGroups/rg-claims/'],
  ])('%s has no name', (id) => {
    expect(foundryAccountName(id)).toBeNull()
  })
})

describe('resource ids leaving the server', () => {
  it('shortens the id in an agent event payload and leaves other payloads alone', () => {
    expect(shortResourceIds({ name: 'triage', foundryResource: FULL })).toEqual({ name: 'triage', foundryResource: 'foundry-claims-prod' })
    expect(shortResourceIds({ name: 'manual', foundryResource: null })).toEqual({ name: 'manual', foundryResource: null })
    expect(shortResourceIds({ foundryResource: 7 })).toEqual({ foundryResource: null })
    expect(shortResourceIds({ a: 1 })).toEqual({ a: 1 })
    expect(shortResourceIds(null)).toBeNull()
  })

  it('gives the cost feed the resource name only', () => {
    const feed = toFeedAgentCost({
      agents: [{ id: 'a', kind: 'foundry', name: 'triage', foundryResource: FULL }],
      days: [{ day: '2026-11-05', agentId: 'a', costUsd: 1 }],
      incomplete: [],
      deliveredThrough: null,
      firstTaggedDay: null,
      stillFillingDays: [],
    })
    expect(feed!.rows[0]!.foundry_resource).toBe('foundry-claims-prod')
    expect(JSON.stringify(feed)).not.toContain('subscriptions')
  })
})
