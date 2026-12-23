import { describe, it, expect } from 'vitest'
import { overAllowanceNothingToDo, usageSentence, type SentenceInput } from '../../../shared/usage/usage-sentence'
import type { AllowanceAsk } from '../../../shared/usage/allowance-ask'

const input = (over: Partial<SentenceInput> = {}): SentenceInput => ({
  lens: 'usage',
  totalUsd: 600,
  totalText: '$600.00',
  top: { name: 'Harbour', usd: 400, text: '$400.00' },
  noProjectUsd: 100,
  noProjectText: '$100.00',
  ...over,
})

describe('usageSentence', () => {
  it('says "most" only when the largest project is more than half', () => {
    expect(usageSentence(input())).toBe("Most of your $600.00 went on Harbour. $100.00 isn't on a project.")
    expect(usageSentence(input({ top: { name: 'Harbour', usd: 300, text: '$300.00' }, noProjectUsd: 0 }))).toBe(
      'Of your $600.00, the largest part, $300.00, went on Harbour.',
    )
  })
  it.each([
    ['smaller than', 250, "Of your $600.00, $200.00 went on Harbour. $250.00 isn't on a project."],
    ['equal to', 200, "Of your $600.00, the largest part, $200.00, went on Harbour. $200.00 isn't on a project."],
    ['larger than', 150, "Of your $600.00, the largest part, $200.00, went on Harbour. $150.00 isn't on a project."],
  ])('words a $200 project %s the amount on no project', (_n, none, want) => {
    const top = { name: 'Harbour', usd: 200, text: '$200.00' }
    expect(usageSentence(input({ top, noProjectUsd: none, noProjectText: `$${none}.00` }))).toBe(want)
  })

  const floor = { period: 'in October', current: true, nothingPriced: false, nothingRecorded: false }
  it('with a total that is only a floor, states amounts and never a share of it', () => {
    const at = { totalText: 'at least $600.00', floor }
    const big = usageSentence(input({ ...at, top: { name: 'Harbour', usd: 590, text: 'at least $590.00' } }))
    expect(big).toBe("You've used at least $600.00 so far in October. At least $590.00 of it went on Harbour. $100.00 isn't on a project.")
    const small = usageSentence(input({ ...at, top: { name: 'Harbour', usd: 200, text: '$200.00' }, noProjectUsd: 0 }))
    expect(small).toBe("You've used at least $600.00 so far in October. $200.00 of it went on Harbour.")
    for (const s of [big, small]) expect(s).not.toMatch(/most|largest|share|%/i)
    expect(usageSentence(input({ ...at, floor: { ...floor, period: 'in this window', current: false }, noProjectUsd: 0 }))).toBe('You used at least $600.00 in this window. $400.00 of it went on Harbour.')
  })

  it('never says none is on a project when a project holds usage with no price', () => {
    const at = { top: null, totalText: 'at least $100.00', floor }
    expect(usageSentence(input({ ...at, unpricedOnProject: true }))).toBe("You've used at least $100.00 so far in October. $100.00 isn't on a project.")
    expect(usageSentence(input(at))).toBe("You've used at least $100.00 so far in October. None of it is on a project.")
  })

  it.each(['usage', 'chargeback'] as const)('with nothing priced says so on the %s lens, with no amount', (lens) => {
    expect(usageSentence(input({ lens, top: null, totalUsd: 0, totalText: 'at least $0.00', noProjectUsd: 0, floor: { ...floor, nothingPriced: true } }))).toBe('Your usage in October has no price yet.')
  })

  it.each(['usage', 'chargeback'] as const)('with figures late and nothing recorded says so on the %s lens, with no amount', (lens) => {
    expect(usageSentence(input({ lens, top: null, totalUsd: 0, totalText: 'at least $0.00', noProjectUsd: 0, floor: { ...floor, nothingRecorded: true } }))).toBe('No usage recorded yet in October.')
  })

  it('never says "at least $0.00" is chargeable: with part unknown and none chargeable so far, that is not known yet', () => {
    const none = { lens: 'chargeback' as const, totalUsd: 0 }
    expect(usageSentence(input({ ...none, totalText: 'at least $0.00', floor }))).toBe("What is chargeable in October isn't fully known yet.")
    expect(usageSentence(input({ ...none, totalText: '$0.00' }))).toBe('$0.00 of your usage is chargeable.')
    expect(usageSentence(input({ lens: 'chargeback', totalText: 'at least $6.00', floor }))).toBe('At least $6.00 of your usage is chargeable.')
  })

  it('covers no project, no usage and the chargeback lens', () => {
    expect(usageSentence(input({ top: null }))).toBe('You used $600.00. None of it is on a project.')
    expect(usageSentence(input({ top: null, totalUsd: 0, totalText: '$0.00', noProjectUsd: 0 }))).toBe('You used $0.00 in this window.')
    expect(usageSentence(input({ lens: 'chargeback', totalText: 'at least $6.00' }))).toBe('At least $6.00 of your usage is chargeable.')
  })
})

describe('overAllowanceNothingToDo', () => {
  const ask = (over: Partial<AllowanceAsk> = {}): AllowanceAsk => ({
    month: '2026-10', allowance_usd: '50.00', total_usd: '60.40', open_usd: '60.40', asked: false, tools: [], steps: [], ...over,
  })

  it.each([
    ['one cent over', { open_usd: '50.01' }, true],
    ['exactly at the allowance', { open_usd: '50.00' }, false],
    ['no allowance', { allowance_usd: '0.00' }, false],
    ['asked', { asked: true }, false],
    ['a step on offer', { steps: ['tag-items' as const] }, false],
    ['answered, only the total still over', { open_usd: '0.00', total_usd: '900.00' }, false],
  ])('%s', (_n, over, want) => {
    expect(overAllowanceNothingToDo(ask(over))).toBe(want)
  })

  it('says nothing while the server has not answered', () => {
    expect(overAllowanceNothingToDo(undefined)).toBe(false)
    expect(overAllowanceNothingToDo(null)).toBe(false)
  })
})
