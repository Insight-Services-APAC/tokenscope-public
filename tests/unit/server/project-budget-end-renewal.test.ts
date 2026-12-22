// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { averageOfMonths, renewalFrom } from '../../../server/projects/budget-end'

const row = { last_budget_ts: '2027-01-01T00:00:00.000000Z', project_end_ts: '2027-03-31T12:00:00.000000Z' }
const TODAY = '2026-12-21'
const state = { lastBudgetDay: '2026-12-31', projectLastDay: '2027-03-31', daysLeft: 10 }
const oneMonth = { monthlyUsd: 2000, fromDay: '2026-12-01', untilDay: '2027-01-01' }

describe('the renewal the page offers', () => {
  it('keeps the last budget monthly rate and totals it for the months to the project end, at the stored bounds', () => {
    const r = renewalFrom(row, state, oneMonth, null, TODAY)
    expect(r).toMatchObject({
      monthly_usd: '2000.00',
      from: '2027-01-01T00:00:00.000000Z',
      until: '2027-03-31T12:00:00.000000Z',
      first_day: '2027-01-01',
      last_day: '2027-03-31',
      recent: null,
    })
    expect(r?.total_usd).toBe('6000.00')
  })

  it('has no renewal without both exact bounds', () => {
    expect(renewalFrom({ ...row, project_end_ts: null }, state, oneMonth, null, TODAY)).toBeNull()
    expect(renewalFrom({ ...row, last_budget_ts: null }, state, oneMonth, null, TODAY)).toBeNull()
  })

  it('has no renewal for a $0 budget: there is no amount to renew', () => {
    expect(renewalFrom(row, state, { ...oneMonth, monthlyUsd: 0 }, null, TODAY)).toBeNull()
  })

  it('with no project end, renews a one month budget for the next month at its rate, from its exact stored end', () => {
    const r = renewalFrom({ ...row, project_end_ts: null }, { ...state, projectLastDay: null }, { monthlyUsd: 1000, fromDay: '2026-12-01', untilDay: '2027-01-01' }, null, TODAY)
    expect(r).toEqual({
      monthly_usd: '1000.00',
      total_usd: '1000.00',
      months: 1,
      from: '2027-01-01T00:00:00.000000Z',
      until: '2027-02-01T00:00:00.000000Z',
      first_day: '2027-01-01',
      last_day: '2027-01-31',
      recent: null,
    })
  })

  it('a yearly budget raised in November renews for twelve months at the new amount, its period running from the first row', () => {
    const r = renewalFrom({ ...row, project_end_ts: null }, { ...state, projectLastDay: null }, { monthlyUsd: 1500, fromDay: '2026-01-01', untilDay: '2027-01-01' }, null, TODAY)
    expect(r).toMatchObject({ monthly_usd: '1500.00', total_usd: '18000.00', months: 12, until: '2028-01-01T00:00:00.000000Z', last_day: '2027-12-31' })
  })

  it('with no project end, renews a three month budget for three months at the same monthly rate', () => {
    const r = renewalFrom({ ...row, project_end_ts: null }, { ...state, projectLastDay: null }, { monthlyUsd: 2000, fromDay: '2026-10-01', untilDay: '2027-01-01' }, null, TODAY)
    expect(r).toMatchObject({ monthly_usd: '2000.00', total_usd: '6000.00', months: 3, until: '2027-04-01T00:00:00.000000Z', last_day: '2027-03-31' })
  })

  it('with no project end, a budget ending mid-month already holds that month, so the renewal starts at the next month start and runs the same number of UTC days', () => {
    // why(invariant): the 30-day budget ends 31 Dec 00:00Z and covers December whole; the renewal starts 1 Jan and, 30 days on, touches January only: $1,000, not a prorated share.
    const r = renewalFrom({ last_budget_ts: '2026-12-31T00:00:00.000000Z', project_end_ts: null }, { lastBudgetDay: '2026-12-31', projectLastDay: null, daysLeft: 10 }, { monthlyUsd: 1000, fromDay: '2026-12-01', untilDay: '2026-12-31' }, null, TODAY)
    expect(r).toMatchObject({ from: '2027-01-01T00:00:00.000000Z', until: '2027-01-31T00:00:00.000000Z', first_day: '2027-01-01', last_day: '2027-01-30', monthly_usd: '1000.00', total_usd: '1000.00', months: 1 })
  })

  it('with no project end, a baseline from 16 Jun to 31 Dec renews from 1 Jan for as long again, Jan to Jul, seven whole months', () => {
    const r = renewalFrom({ last_budget_ts: '2026-12-31T00:00:00.000000Z', project_end_ts: null }, { lastBudgetDay: '2026-12-31', projectLastDay: null, daysLeft: 10 }, { monthlyUsd: 1000, fromDay: '2026-06-16', untilDay: '2026-12-31' }, null, TODAY)
    expect(r).toMatchObject({ from: '2027-01-01T00:00:00.000000Z', until: '2027-07-18T00:00:00.000000Z', first_day: '2027-01-01', last_day: '2027-07-17', months: 7, total_usd: '7000.00' })
  })

  it('never offers a renewal that would start at or after its own end', () => {
    expect(
      renewalFrom(
        { last_budget_ts: '2026-12-31T00:00:00.000000Z', project_end_ts: '2026-12-31T18:00:00.000000Z' },
        { lastBudgetDay: '2026-12-31', projectLastDay: '2026-12-31', daysLeft: 10 },
        oneMonth,
        null,
        TODAY,
      ),
    ).toBeNull()
  })

  it('with no project end, a budget that lapsed months ago renews by whole periods until it covers today', () => {
    const lapsed = renewalFrom(
      { last_budget_ts: '2026-04-01T00:00:00.000000Z', project_end_ts: null },
      { lastBudgetDay: '2026-03-31', projectLastDay: null, daysLeft: -262 },
      { monthlyUsd: 1000, fromDay: '2026-01-01', untilDay: '2026-04-01' },
      null,
      '2026-12-18',
    )
    expect(lapsed).toMatchObject({ from: '2026-04-01T00:00:00.000000Z', until: '2027-01-01T00:00:00.000000Z', monthly_usd: '1000.00', months: 9, total_usd: '9000.00' })
  })

  it('with no project end, a budget ending at noon starts its renewal at the next UTC month start, at midnight', () => {
    const r = renewalFrom(
      { last_budget_ts: '2026-12-31T12:00:00.000000Z', project_end_ts: null },
      { lastBudgetDay: '2026-12-31', projectLastDay: null, daysLeft: 13 },
      { monthlyUsd: 1000, fromDay: '2026-12-01', untilDay: '2026-12-31' },
      null,
      '2026-12-18',
    )
    expect(r).toMatchObject({ from: '2027-01-01T00:00:00.000000Z', until: '2027-01-31T00:00:00.000000Z', first_day: '2027-01-01', last_day: '2027-01-30', total_usd: '1000.00' })
  })

  it('the recent spend is context beside the amount and never changes it', () => {
    const recent = averageOfMonths([1500, 2000, 2000])
    const r = renewalFrom(row, state, oneMonth, recent, TODAY)
    expect(r?.monthly_usd).toBe('2000.00')
    expect(r?.recent).toEqual({ months: 3, average_usd: '1833.00' })
  })
})

describe('the project average over its settled months', () => {
  it('shows the months there are, and nothing when there are none', () => {
    expect(averageOfMonths([])).toBeNull()
    expect(averageOfMonths([900])).toEqual({ months: 1, average_usd: '900.00' })
    expect(averageOfMonths([900, 1100])).toEqual({ months: 2, average_usd: '1000.00' })
  })
})

describe('a renewal to a project end that is not at midnight', () => {
  it('still offers a renewal when the project ends later on the day the budget ends', () => {
    const r = renewalFrom(
      { last_budget_ts: '2027-01-01T00:00:00.000000Z', project_end_ts: '2027-01-01T12:00:00.000000Z' },
      { lastBudgetDay: '2026-12-31', projectLastDay: '2027-01-01', daysLeft: 10 },
      oneMonth,
      null,
      TODAY,
    )
    expect(r).toMatchObject({ until: '2027-01-01T12:00:00.000000Z', first_day: '2027-01-01', last_day: '2027-01-01' })
    expect(Number(r?.total_usd)).toBeGreaterThan(0)
  })
})
