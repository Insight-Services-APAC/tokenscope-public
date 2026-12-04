import { describe, it, expect } from 'vitest'
import { overBudgetSubject, unjudgedLine } from '../../../server/workers/budget-alert'

const NOV = new Date('2026-11-13T09:00:00Z')

describe('overBudgetSubject (#647)', () => {
  it('a few cents over reads in cents, never "$0 over"', () => {
    expect(overBudgetSubject('Acme', 0.1, NOV)).toBe('Acme was $0.10 over its November budget at an hourly check')
  })

  it('an overrun that rounds to $0.00 reads "less than $0.01", never "$0.00 over"', () => {
    expect(overBudgetSubject('Acme', 0.004, NOV)).toBe('Acme was less than $0.01 over its November budget at an hourly check')
    expect(overBudgetSubject('Acme', 1.005 - 1, NOV)).toBe('Acme was less than $0.01 over its November budget at an hourly check')
  })

  it('a large overrun keeps its thousands separator and cents', () => {
    expect(overBudgetSubject('Acme', 1250.4, NOV)).toBe('Acme was $1,250.40 over its November budget at an hourly check')
  })

  it('names the UTC month, not the host month', () => {
    expect(overBudgetSubject('Acme', 5, new Date('2026-10-31T23:30:00Z'))).toBe('Acme was $5.00 over its October budget at an hourly check')
  })
})

describe('unjudgedLine (issue 952)', () => {
  const tail = '; later checks could not judge it, because its month total is incomplete'
  it('says later checks could not judge, once', () => {
    const line = overBudgetSubject('Acme', 5, NOV)
    expect(unjudgedLine(line)).toBe(`Acme was $5.00 over its November budget at an hourly check${tail}`)
    expect(unjudgedLine(unjudgedLine(line))).toBe(unjudgedLine(line))
  })
  it('drops an old line\'s claim about the last hourly check', () => {
    expect(unjudgedLine('Acme was $5.00 over its November budget at the last hourly check')).toBe(`Acme was $5.00 over its November budget at an hourly check${tail}`)
  })
  it('a nearly-used line gets the same tail', () => {
    expect(unjudgedLine('Acme has used 85% of its November budget')).toBe(`Acme has used 85% of its November budget${tail}`)
  })
})
