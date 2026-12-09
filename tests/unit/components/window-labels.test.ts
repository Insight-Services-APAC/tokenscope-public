// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { ownerWindowLabel, quarterLabel, monthLabel } from '../../../app/components/reporting/window-labels'
import type { CostCentreWindow } from '../../../shared/schemas/cost-centres'

const w = (o: Partial<CostCentreWindow>): CostCentreWindow => ({
  from: '2026-08-01',
  to: '2026-08-01',
  month: null,
  runs_to_now: false,
  ...o,
})

describe('ownerWindowLabel', () => {
  it('names a whole calendar month by its month', () => {
    expect(ownerWindowLabel(w({ month: '2026-05', from: '2026-05-01', to: '2026-05-31' }))).toBe(
      'May 2026',
    )
  })

  it('names a still-running window inside its start month as month-to-date', () => {
    expect(ownerWindowLabel(w({ from: '2026-08-01', to: '2026-08-14', runs_to_now: true }))).toBe(
      'August 2026 to date',
    )
  })

  it('does NOT call a multi-month clamped range month-to-date', () => {
    const label = ownerWindowLabel(w({ from: '2026-05-01', to: '2026-08-01', runs_to_now: true }))
    expect(label).toBe('2026-05-01 → 2026-08-01')
    expect(label).not.toContain('to date')
    expect(label).not.toContain('May')
  })

  it('does not call a mid-month start month-to-date even within one month', () => {
    expect(ownerWindowLabel(w({ from: '2026-08-03', to: '2026-08-14', runs_to_now: true }))).toBe(
      '2026-08-03 → 2026-08-14',
    )
  })

  it('does not call a completed range month-to-date, even starting on a 1st', () => {
    expect(ownerWindowLabel(w({ from: '2026-05-01', to: '2026-05-20', runs_to_now: false }))).toBe(
      '2026-05-01 → 2026-05-20',
    )
  })

  it('renders empty before the response lands, never a stale or invented period', () => {
    expect(ownerWindowLabel(null)).toBe('')
    expect(ownerWindowLabel(undefined)).toBe('')
  })

  it('spans a year boundary without claiming the start month', () => {
    expect(ownerWindowLabel(w({ from: '2025-12-01', to: '2026-02-10', runs_to_now: true }))).toBe(
      '2025-12-01 → 2026-02-10',
    )
  })
})

describe('quarterLabel', () => {
  it('names an exact calendar quarter', () => {
    expect(quarterLabel('2026-01-01', '2026-03-31', 1)).toBe('Q1 2026')
    expect(quarterLabel('2026-04-01', '2026-06-30', 1)).toBe('Q2 2026')
    expect(quarterLabel('2026-07-01', '2026-09-30', 1)).toBe('Q3 2026')
    expect(quarterLabel('2026-10-01', '2026-12-31', 1)).toBe('Q4 2026')
  })

  it('returns null for a span of THREE quarters that merely starts on one', () => {
    expect(quarterLabel('2026-04-01', '2026-12-31', 1)).toBeNull()
  })

  it('returns null for a partial quarter, so a short range is never named whole', () => {
    expect(quarterLabel('2026-04-01', '2026-05-15', 1)).toBeNull()
    expect(quarterLabel('2026-04-01', '2026-06-29', 1)).toBeNull()
  })

  it('returns null when the range does not start a quarter', () => {
    expect(quarterLabel('2026-02-01', '2026-04-30', 1)).toBeNull()
    expect(quarterLabel('2026-04-15', '2026-06-30', 1)).toBeNull()
  })

  it('pins the Q4 boundary: it ends 12-31, and January in the upper bound is not Q4', () => {
    expect(quarterLabel('2026-10-01', '2026-12-31', 1)).toBe('Q4 2026')
    expect(quarterLabel('2026-10-01', '2027-01-31', 1)).toBeNull()
  })

  it('accounts for a leap February in Q1', () => {
    expect(quarterLabel('2028-01-01', '2028-03-31', 1)).toBe('Q1 2028')
  })
})

describe('quarterLabel with a financial year start', () => {
  it('names the quarters of a July-start year by the year the financial year ends in', () => {
    expect(quarterLabel('2026-07-01', '2026-09-30', 7)).toBe('Q1 FY27')
    expect(quarterLabel('2026-10-01', '2026-12-31', 7)).toBe('Q2 FY27')
    expect(quarterLabel('2027-04-01', '2027-06-30', 7)).toBe('Q4 FY27')
  })

  it('names the quarters of a February-start year, and refuses a calendar quarter that is not one', () => {
    expect(quarterLabel('2026-02-01', '2026-04-30', 2)).toBe('Q1 FY27')
    expect(quarterLabel('2026-04-01', '2026-06-30', 2)).toBeNull()
    expect(quarterLabel('2026-10-01', '2026-12-31', 7)).not.toBe('Q4 2026')
  })
})

describe('monthLabel', () => {
  it("names a month in UTC, never the viewer local zone", () => {
    expect(monthLabel('2026-01')).toBe('January 2026')
    expect(monthLabel('2026-12')).toBe('December 2026')
  })

  it('returns the input unchanged when it is not a month', () => {
    expect(monthLabel('not-a-month')).toBe('not-a-month')
    expect(monthLabel('')).toBe('')
  })
})

describe('malformed and adversarial input', () => {
  it('does not accept a structurally invalid start as a quarter', () => {
    expect(quarterLabel('2026-04garbage-01', '2026-06-30', 1)).toBeNull()
    expect(quarterLabel('', '2026-06-30', 1)).toBeNull()
    expect(quarterLabel('2026-4-01', '2026-06-30', 1)).toBeNull()
  })

  it('matches the WHOLE string, so no prefix or suffix can smuggle a quarter in', () => {
    expect(quarterLabel('x2026-04-01', '2026-06-30', 1)).toBeNull()
    expect(quarterLabel('2026-04-01extra', '2026-06-30', 1)).toBeNull()
    expect(quarterLabel('junk/2026-04-01', '2026-06-30', 1)).toBeNull()
  })

  it('does not remap low years the way Date.UTC did', () => {
    expect(quarterLabel('0099-01-01', '1999-03-31', 1)).toBeNull()
    expect(quarterLabel('0099-01-01', '0099-03-31', 1)).toBe('Q1 0099')
  })

  it('rejects month metadata that contradicts the bounds it came with', () => {
    expect(
      ownerWindowLabel({ month: '2026-05', from: '2026-05-01', to: '2026-06-30', runs_to_now: false }),
    ).toBe('2026-05-01 → 2026-06-30')
  })

  it('accepts month metadata that agrees, including a leap February', () => {
    expect(
      ownerWindowLabel({ month: '2028-02', from: '2028-02-01', to: '2028-02-29', runs_to_now: false }),
    ).toBe('February 2028')
    expect(
      ownerWindowLabel({ month: '2026-02', from: '2026-02-01', to: '2026-02-28', runs_to_now: false }),
    ).toBe('February 2026')
    expect(
      ownerWindowLabel({ month: '1900-02', from: '1900-02-01', to: '1900-02-28', runs_to_now: false }),
    ).toBe('February 1900')
    expect(
      ownerWindowLabel({ month: '2000-02', from: '2000-02-01', to: '2000-02-29', runs_to_now: false }),
    ).toBe('February 2000')
  })

  it('handles a collapsed single-day window', () => {
    expect(
      ownerWindowLabel({ month: null, from: '2026-08-01', to: '2026-08-01', runs_to_now: true }),
    ).toBe('August 2026 to date')
  })
})
