import { describe, it, expect } from 'vitest'
import { foldGroups, type RawGroup } from '../../../server/usage/spend/core'

const g = (o: Partial<RawGroup>): RawGroup => ({
  dims: {}, model: null, modelLabel: null, qualifier: null, provenance: null, reason: null,
  usd: 0, tokens: 0, interactions: 0, unpriced: 0, unpricedRecords: 0, tools: [], agg: {}, ...o,
})
const fold = (raw: RawGroup[]) => foldGroups(raw, () => ({ key: 'k', label: 'k' }))[0]!

describe('foldGroups records a gap only for money with no model', () => {
  it('a measured model is no gap, with or without a qualifier', () => {
    const row = fold([g({ model: 'gpt-6.1-terra', usd: 5 }), g({ model: 'gpt-6.1-terra', qualifier: 'High', usd: 3 })])
    expect(row.gaps).toEqual([])
    expect(row.usd).toBe(8)
  })
  it('a second row with the same qualifier is no gap either', () => {
    const row = fold([
      g({ model: 'claude-opus-5-5', qualifier: 'High', usd: 3 }),
      g({ model: 'claude-opus-5-5', qualifier: 'High', usd: 2 }),
    ])
    expect(row.gaps).toEqual([])
    expect(row.qualifiers).toEqual(['High'])
  })
  it('unmodelled money is a gap by its reason, "unknown" when it has none', () => {
    const row = fold([g({ model: 'm', usd: 4 }), g({ usd: 6, reason: 'provider-day-grain' }), g({ usd: 1 })])
    expect(row.gaps).toEqual([{ reason: 'provider-day-grain', usd: 6 }, { reason: 'unknown', usd: 1 }])
  })
})
