import { describe, it, expect } from 'vitest'
import { AiBudgetUnitsQuery } from '../../../shared/schemas/ai-budget-views'

const ID = '9a1e0000-0000-4000-8000-0000000000a2'
const parse = (people_cursor: string) => AiBudgetUnitsQuery.safeParse({ people_cursor }).success

describe('people_cursor is validated in both parts', () => {
  it('accepts what the reader emits: a numeric amount and a teammate uuid', () => {
    expect(parse(`12.345678|${ID}`)).toBe(true)
    expect(parse(`0|${ID}`)).toBe(true)
  })

  it('refuses a cursor SQL would cast-fail on', () => {
    for (const bad of ['bad|bad', `bad|${ID}`, '1.5|bad', '1.5', `1.5|${ID}|x`, `1e5|${ID}`, `-1|${ID}`, `|${ID}`]) {
      expect(parse(bad), bad).toBe(false)
    }
  })
})
