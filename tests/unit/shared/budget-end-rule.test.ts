import { describe, it, expect } from 'vitest'
import {
  BUDGET_END_WARN_DAYS,
  budgetEndLine,
  budgetEndsWithNothingAfter,
  dayWords,
  monthsSpanned,
  monthsWords,
  renewalTerms,
  utcDaysBetween,
  type BudgetEndFacts,
} from '../../../shared/projects/budget-end'

const base: BudgetEndFacts = {
  today: '2026-12-17',
  lastBudgetDay: '2026-12-31',
  openEnded: false,
  projectLastDay: '2027-03-31',
  projectEnded: false,
  acknowledgedDay: null,
}

describe('when a budget ending with nothing after it is raised', () => {
  it('raises on the 14th day before the last budget day, not on the 15th', () => {
    expect(budgetEndsWithNothingAfter({ ...base, today: '2026-12-17' })).toEqual({ lastBudgetDay: '2026-12-31', projectLastDay: '2027-03-31', daysLeft: 14 })
    expect(budgetEndsWithNothingAfter({ ...base, today: '2026-12-16' })).toBeNull()
    expect(BUDGET_END_WARN_DAYS).toBe(14)
  })

  it('keeps raising on the last budget day and after it while the project carries on', () => {
    expect(budgetEndsWithNothingAfter({ ...base, today: '2026-12-31' })?.daysLeft).toBe(0)
    expect(budgetEndsWithNothingAfter({ ...base, today: '2027-01-05' })?.daysLeft).toBe(-5)
  })

  it('counts days across a month and a year boundary in UTC days', () => {
    expect(utcDaysBetween('2026-12-17', '2027-01-01')).toBe(15)
    expect(utcDaysBetween('2028-02-28', '2028-03-01')).toBe(2)
  })

  it('an open-ended budget never raises it', () => {
    expect(budgetEndsWithNothingAfter({ ...base, openEnded: true })).toBeNull()
  })

  it('a project with no budget at all is not this alert', () => {
    expect(budgetEndsWithNothingAfter({ ...base, lastBudgetDay: null })).toBeNull()
  })

  it('does not raise when the project ends on or before the last budget day', () => {
    expect(budgetEndsWithNothingAfter({ ...base, projectLastDay: '2026-12-31' })).toBeNull()
    expect(budgetEndsWithNothingAfter({ ...base, projectLastDay: '2026-12-20' })).toBeNull()
  })

  it('a project with no end date does not raise it', () => {
    expect(budgetEndsWithNothingAfter({ ...base, projectLastDay: null })).toBeNull()
  })

  it('does not raise for a project that has ended', () => {
    expect(budgetEndsWithNothingAfter({ ...base, projectEnded: true })).toBeNull()
  })
})

describe('when it clears', () => {
  it('clears when the manager said this budget end is meant to end', () => {
    expect(budgetEndsWithNothingAfter({ ...base, acknowledgedDay: '2026-12-31' })).toBeNull()
  })

  it('a budget that ends later is a new end, so an old answer does not hide it', () => {
    expect(budgetEndsWithNothingAfter({ ...base, lastBudgetDay: '2027-01-31', today: '2027-01-20', acknowledgedDay: '2026-12-31' })).not.toBeNull()
  })

  it('clears when a later budget is added (the last budget day moves out of the window)', () => {
    expect(budgetEndsWithNothingAfter({ ...base, lastBudgetDay: '2027-03-31' })).toBeNull()
  })

  it('clears when the end date moves up to the last budget day', () => {
    expect(budgetEndsWithNothingAfter({ ...base, projectLastDay: '2026-12-31' })).toBeNull()
  })
})

describe('the renewal period', () => {
  it('counts months by the share of each calendar month covered', () => {
    expect(monthsSpanned('2027-01-01', '2027-02-01')).toBe(1)
    expect(monthsSpanned('2027-01-01', '2027-04-01')).toBe(3)
    expect(monthsSpanned('2027-02-01', '2027-02-15')).toBeCloseTo(0.5, 5)
    expect(monthsSpanned('2026-12-16', '2027-01-16')).toBeCloseTo(16 / 31 + 15 / 31, 5)
    expect(monthsSpanned('2027-01-10', '2027-01-10')).toBe(0)
  })

  it('a budget is a period total: renewing keeps its monthly rate and totals it over the months renewed', () => {
    expect(renewalTerms({ totalUsd: 2000, fromDay: '2026-12-01', untilDay: '2027-01-01' }, { fromDay: '2027-01-01', untilDay: '2027-04-01' })).toEqual({ monthlyUsd: 2000, totalUsd: 6000, months: 3 })
    expect(renewalTerms({ totalUsd: 6000, fromDay: '2026-10-01', untilDay: '2027-01-01' }, { fromDay: '2027-01-01', untilDay: '2027-03-01' })).toEqual({ monthlyUsd: 2000, totalUsd: 4000, months: 2 })
  })

  it('has no terms for an empty period on either side', () => {
    expect(renewalTerms({ totalUsd: 100, fromDay: '2026-12-01', untilDay: '2026-12-01' }, { fromDay: '2027-01-01', untilDay: '2027-02-01' })).toBeNull()
    expect(renewalTerms({ totalUsd: 100, fromDay: '2026-12-01', untilDay: '2027-01-01' }, { fromDay: '2027-01-01', untilDay: '2027-01-01' })).toBeNull()
  })

  it('names its months in UTC, with the year only when it crosses one', () => {
    expect(monthsWords('2027-01-01', '2027-03-31')).toBe('Jan to Mar')
    expect(monthsWords('2027-01-01', '2027-01-31')).toBe('Jan')
    expect(monthsWords('2026-11-16', '2027-02-28')).toBe('Nov 2026 to Feb 2027')
    expect(monthsWords('2026-12-01', '2026-12-31')).toBe('Dec')
  })
})

describe('the words', () => {
  it('writes the day in UTC words and the line the Inbox shows', () => {
    expect(dayWords('2026-12-31')).toBe('31 Dec 2026')
    expect(dayWords('2027-01-05')).toBe('5 Jan 2027')
    expect(budgetEndLine('Harbour Portal', '2026-12-31')).toBe("Harbour Portal's budget ends on 31 Dec 2026 and nothing follows it.")
  })
})
