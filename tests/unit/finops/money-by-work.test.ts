import { describe, it, expect } from 'vitest'
import { moneyRows } from '../../../server/finops/money-by-work'
import type { PersonWorkSpend } from '../../../server/usage/spend'
import { PROVIDER_CAPABILITIES, SOURCE_KEYS, workKindOf, type WorkKind } from '../../../shared/usage/provider-capabilities'

const spend = (kind: WorkKind | null, people: string[], usd = 1): PersonWorkSpend[] => people.map((teammateId) => ({ teammateId, kind, usd }))
const five = ['a', 'b', 'c', 'd', 'e']
const shape = (s: PersonWorkSpend[], named = false) => moneyRows(s, named).map((r) => [r.key, r.usd, r.people])

describe('money rows', () => {
  it('sorts by spend and keeps what is not split last', () => {
    expect(shape([...spend(null, five, 9), ...spend('coding', five, 2), ...spend('review', five, 3)])).toEqual([
      ['review', 15, 5], ['coding', 10, 5], ['unsplit', 45, 5],
    ])
  })

  it('folds small kinds by different people, so the same two people in three kinds are still two', () => {
    const two = ['a', 'b']
    const rows = shape([...spend('agents', two), ...spend('knowledge', two), ...spend(null, two), ...spend('review', five), ...spend('coding', [...five, 'f'])])
    expect(rows).toEqual([['coding', 6, 6], ['small', 11, 5]])
  })

  it('names on: every kind keeps its own row', () => {
    expect(shape([...spend('agents', ['a']), ...spend('coding', five)], true)).toEqual([['coding', 5, 5], ['agents', 1, 1]])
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
