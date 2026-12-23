import { describe, it, expect } from 'vitest'
import { outlookHeadline, type HeadlineFacts } from '../../../shared/projects/outlook-headline'

type Over = Partial<Omit<HeadlineFacts, 'frame' | 'project'>> & { frame?: Partial<HeadlineFacts['frame']>; ended?: boolean }
const facts = ({ frame, ended, ...over }: Over = {}): HeadlineFacts =>
  ({
    used_usd: '1204.75',
    budget_usd: '2500.00',
    forecast_end_usd: '1334.20',
    dollars_incomplete: null,
    frame: { kind: 'month', from: '2026-10-01', to: '2026-10-31', today: '2026-10-28', since_label: 'this month', ...frame },
    project: { ended: ended ?? false },
    ...over,
  }) as HeadlineFacts
const text = (over: Over = {}) => outlookHeadline(facts(over)).text

describe('the project page headline', () => {
  it('says what is used, of what, and where the month ends', () => {
    expect(outlookHeadline(facts())).toEqual({
      text: '$1,204.75 of $2,500 used. At this pace, October ends at $1,334.',
      over: false,
      noBudget: false,
    })
  })

  it('says how far past the budget a forecast goes, without calling the project over', () => {
    const h = outlookHeadline(facts({ forecast_end_usd: '2650.40' }))
    expect(h.text).toBe('$1,204.75 of $2,500 used. At this pace, October ends at $2,650, $150 over.')
    expect(h.over).toBe(false)
  })

  it('over the budget: the exact amount over, and no forecast', () => {
    expect(outlookHeadline(facts({ used_usd: '2612.60' }))).toEqual({
      text: "$2,612.60 of $2,500 used. That's $112.60 over.",
      over: true,
      noBudget: false,
    })
  })

  it('exactly on the budget is not over', () => {
    expect(outlookHeadline(facts({ used_usd: '2500.00', forecast_end_usd: null })).over).toBe(false)
  })

  it('no budget: says so, and never compares', () => {
    for (const budget_usd of [null, '0.00']) {
      expect(outlookHeadline(facts({ budget_usd } as Over))).toEqual({
        text: '$1,204.75 used in October. No budget is set.',
        over: false,
        noBudget: true,
      })
    }
  })

  it('usage with no price: a floor, and over only when the floor itself is', () => {
    expect(text({ lower_bound: true, forecast_end_usd: null })).toBe('At least $1,204.75 of $2,500 used.')
    expect(outlookHeadline(facts({ lower_bound: true, used_usd: '2612.60' }))).toMatchObject({
      text: "At least $2,612.60 of $2,500 used. That's at least $112.60 over.",
      over: true,
    })
  })

  it('nothing priced at all: unknown, never $0.00', () => {
    expect(text({ lower_bound: true, used_usd: '0.00' })).toBe('The cost in October is unknown: the usage has no price yet. The budget is $2,500.')
    expect(text({ lower_bound: true, used_usd: '0.00', budget_usd: null } as Over)).toContain('No budget is set.')
  })

  it('an incomplete total gives no forecast, and is over only when what is known already is', () => {
    const want = 'At least $1,204.75 of $2,500 used. The total is incomplete, so there is no forecast.'
    expect(text({ dollars_incomplete: 'Agent cost not delivered' })).toBe(want)
    expect(text({ incomplete_reasons: ['A', 'B'] })).toBe(want)
    expect(outlookHeadline(facts({ dollars_incomplete: 'x', used_usd: '9000.00' }))).toMatchObject({
      text: "At least $9,000.00 of $2,500 used. That's at least $6,500 over.",
      over: true,
    })
  })

  it('an incomplete total is rounded down, and one with no known cent is unknown, never "At least $0.00"', () => {
    expect(text({ dollars_incomplete: 'x', used_usd: '1204.756' })).toContain('At least $1,204.75 of')
    expect(text({ dollars_incomplete: 'x', used_usd: '0.00' })).toBe('The cost in October is unknown: the total is incomplete. The budget is $2,500.')
  })

  it('an estimate under $100 keeps both digits of its cents', () => {
    expect(text({ budget_usd: '50.00', used_usd: '20.00', forecast_end_usd: '62.50' })).toContain('ends at $62.50, $12.50 over.')
    expect(text({ budget_usd: '50.00', used_usd: '20.00', forecast_end_usd: '50.30' })).toContain('$0.30 over.')
  })

  it('a closed month is named, with its year when it is not this one', () => {
    expect(text({ forecast_end_usd: null, frame: { closed_month: '2026-09' } })).toBe('$1,204.75 of $2,500 used in September.')
    expect(text({ forecast_end_usd: null, frame: { closed_month: '2025-12' } })).toBe('$1,204.75 of $2,500 used in December 2025.')
  })

  it('a project with an end date counts from its start, and an ended one says when', () => {
    const frame = { kind: 'project' as const, from: '2026-08-03', to: '2026-11-30', since_label: 'since 3 August' }
    expect(text({ frame })).toBe('$1,204.75 of $2,500 used since 3 August. At this pace, the project ends at $1,334.')
    expect(text({ frame: { ...frame, to: '2026-10-20' }, ended: true })).toBe('$1,204.75 of $2,500 used since 3 August. The project ended on 20 October 2026.')
    const month = { kind: 'month' as const, from: '2026-09-01', to: '2026-09-30', closed_month: '2026-09' }
    expect(text({ frame: month, ended: true, forecast_end_usd: null })).toBe('$1,204.75 of $2,500 used in September.')
  })
})
