import { describe, it, expect } from 'vitest'
import { moneyRows } from '../../../server/finops/money-by-work'
import type { PersonWorkSpend } from '../../../server/usage/spend'
import { PROVIDER_CAPABILITIES, SOURCE_KEYS, workKindOf, type WorkKind } from '../../../shared/usage/provider-capabilities'

const spend = (kind: WorkKind | null, people: string[], usd = 1): PersonWorkSpend[] => people.map((teammateId) => ({ teammateId, kind, usd, unpriced: false }))
const five = ['a', 'b', 'c', 'd', 'e']
const shape = (s: PersonWorkSpend[]) => moneyRows(s).map((r) => [r.key, r.usd, r.people])

describe('money rows', () => {
  it('sorts by spend and keeps what is not split last', () => {
    expect(shape([...spend(null, five, 9), ...spend('coding', five, 2), ...spend('review', five, 3)])).toEqual([
      ['review', 15, 5], ['coding', 10, 5], ['unsplit', 45, 5],
    ])
  })

  it('counts different people in each kind, so the same two people in two kinds are two in both', () => {
    const two = ['a', 'b']
    expect(shape([...spend('agents', two, 2), ...spend('knowledge', two), ...spend('knowledge', two), ...spend('coding', five)])).toEqual([
      ['coding', 5, 5], ['agents', 4, 2], ['knowledge', 4, 2],
    ])
  })

  it('every kind keeps its own row, however few people it has', () => {
    expect(shape([...spend('agents', ['a']), ...spend('coding', five), ...spend(null, ['b'])])).toEqual([
      ['coding', 5, 5], ['agents', 1, 1], ['unsplit', 1, 1],
    ])
  })
})

describe('usage with no price', () => {
  const unpriced = (kind: WorkKind, people: string[], usd = 0) => spend(kind, people, usd).map((s) => ({ ...s, unpriced: true }))
  it('makes its own row a floor, and no other', () => {
    expect(moneyRows([...spend('coding', five), ...unpriced('coding', ['a']), ...spend('review', five, 9)])).toEqual([
      { key: 'review', usd: 45, people: 5 }, { key: 'coding', usd: 5, people: 5, lower_bound: true },
    ])
  })
})

describe('kind of work', () => {
  it('every source of the table answers with its own kind', () => {
    for (const k of SOURCE_KEYS) {
      const c = PROVIDER_CAPABILITIES[k]
      for (const tool of c.tools) expect(workKindOf(tool, c.surface), `${k} ${tool}`).toBe(c.work)
    }
  })
  it('never guesses: an unknown tool, or Copilot with no surface, has none', () => {
    expect(workKindOf('something-new')).toBeNull()
    expect(workKindOf(null)).toBeNull()
    expect(workKindOf('copilot-cli')).toBeNull()
  })
})
