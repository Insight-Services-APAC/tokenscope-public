// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { averageOfMonths, renewalFrom } from '../../../server/projects/budget-end'

const row = { last_budget_ts: '2027-01-01T00:00:00.000000Z', project_end_ts: '2027-03-31T12:00:00.000000Z' }
const state = { lastBudgetDay: '2026-12-31', projectLastDay: '2027-03-31', daysLeft: 10 }
const oneMonth = { totalUsd: 2000, fromDay: '2026-12-01', untilDay: '2027-01-01' }

describe('the renewal the page offers', () => {
  it('keeps the last budget monthly rate and totals it for the months to the project end, at the stored bounds', () => {
    const r = renewalFrom(row, state, oneMonth, null)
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
    expect(renewalFrom({ ...row, project_end_ts: null }, state, oneMonth, null)).toBeNull()
    expect(renewalFrom({ ...row, last_budget_ts: null }, state, oneMonth, null)).toBeNull()
  })

  it('the recent spend is context beside the amount and never changes it', () => {
    const recent = averageOfMonths([1500, 2000, 2000])
    const r = renewalFrom(row, state, oneMonth, recent)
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
