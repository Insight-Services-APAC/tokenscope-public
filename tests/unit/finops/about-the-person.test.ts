import { describe, expect, it } from 'vitest'
import { aboutThePerson } from '../../../shared/finops/opportunities'

describe('an insight told to a FinOps reader', () => {
  it.each([
    ['98% of your classified spend runs on frontier-tier models.', '98% of their classified spend runs on frontier-tier models.'],
    ['Your sessions carry a large tool surface; keep the handful you actually use.', 'Their sessions carry a large tool surface; keep the handful they actually use.'],
    ['You wrote 12M, so you pay to cache context.', 'They wrote 12M, so they pay to cache context.'],
    ["Half of your subagents' spend is yours to steer yourself.", "Half of their subagents' spend is theirs to steer themselves."],
  ])('%s', (said, told) => {
    expect(aboutThePerson(said)).toBe(told)
  })

  it('leaves other words alone', () => {
    expect(aboutThePerson('Youth programme: 3 bayou sessions')).toBe('Youth programme: 3 bayou sessions')
  })
})
