import { describe, it, expect } from 'vitest'
import { isFyStartMonth, previousQuarters, quarterToDate, resolveFinancialCalendar, withFinancialCalendar, yearToDate } from '../../../shared/reports/financial-year'

describe('resolveFinancialCalendar', () => {
  it('with the January default, the year and quarter are the calendar ones, named as before', () => {
    const c = resolveFinancialCalendar('2026-12-08', 1)
    expect(c).toMatchObject({ yearStart: '2026-01-01', yearEnd: '2026-12-31', yearLabel: '2026', yearStartLabel: '1 Jan' })
    expect(c.quarter).toEqual({ from: '2026-10-01', to: '2026-12-31', label: 'Q4 2026', months: 'Oct to Dec' })
  })

  it('a July start makes October to December Q2 of the year ending in June, FY27', () => {
    const c = resolveFinancialCalendar('2026-12-08', 7)
    expect(c).toMatchObject({ yearStart: '2026-07-01', yearEnd: '2027-06-30', yearLabel: 'FY27', yearStartLabel: '1 Jul' })
    expect(c.quarter).toEqual({ from: '2026-10-01', to: '2026-12-31', label: 'Q2 FY27', months: 'Oct to Dec' })
  })

  it('before the start month the year began the calendar year before', () => {
    const c = resolveFinancialCalendar('2027-03-15', 7)
    expect(c.yearStart).toBe('2026-07-01')
    expect(c.quarter).toMatchObject({ from: '2027-01-01', to: '2027-03-31', label: 'Q3 FY27' })
  })

  it('quarters can cross a calendar year: a November start puts January in the quarter from November', () => {
    const c = resolveFinancialCalendar('2027-01-10', 11)
    expect(c).toMatchObject({ yearStart: '2026-11-01', yearEnd: '2027-10-31', yearLabel: 'FY27' })
    expect(c.quarter).toEqual({ from: '2026-11-01', to: '2027-01-31', label: 'Q1 FY27', months: 'Nov to Jan' })
  })

  it('the first day of the year is in Q1 and the last in Q4; leap February ends on the 29th', () => {
    expect(resolveFinancialCalendar('2027-07-01', 7).quarter.label).toBe('Q1 FY28')
    expect(resolveFinancialCalendar('2028-06-30', 7).quarter.label).toBe('Q4 FY28')
    expect(resolveFinancialCalendar('2028-02-10', 12).quarter).toMatchObject({ from: '2027-12-01', to: '2028-02-29' })
  })

  it('falls back to January for a month that is not 1 to 12', () => {
    expect(resolveFinancialCalendar('2026-12-08', 13).startMonth).toBe(1)
    expect(isFyStartMonth(0)).toBe(false)
    expect(isFyStartMonth(12)).toBe(true)
    expect(isFyStartMonth(6.5)).toBe(false)
  })
})

describe('to-date ranges and previous quarters', () => {
  const july = resolveFinancialCalendar('2026-12-08', 7)
  const jan = resolveFinancialCalendar('2026-12-08', 1)

  it('year to date runs from the year start to the last settled day', () => {
    expect(yearToDate(july, '2026-12-07')).toEqual({ from: '2026-07-01', to: '2026-12-07' })
    expect(yearToDate(jan, '2026-12-07')).toEqual({ from: '2026-01-01', to: '2026-12-07' })
  })

  it('has no range until a day of the period has settled', () => {
    const first = resolveFinancialCalendar('2026-07-01', 7)
    expect(yearToDate(first, '2026-06-30')).toBeNull()
    expect(quarterToDate(first, '2026-06-30')).toBeNull()
    expect(quarterToDate(resolveFinancialCalendar('2026-07-02', 7), '2026-07-01')).toEqual({ from: '2026-07-01', to: '2026-07-01' })
  })

  it('previous quarters step back across years, newest first', () => {
    expect(previousQuarters(july, 3).map((q) => [q.from, q.to, q.label])).toEqual([
      ['2026-07-01', '2026-09-30', 'Q1 FY27'],
      ['2026-04-01', '2026-06-30', 'Q4 FY26'],
      ['2026-01-01', '2026-03-31', 'Q3 FY26'],
    ])
    expect(previousQuarters(jan, 2).map((q) => q.label)).toEqual(['Q3 2026', 'Q2 2026'])
    expect(previousQuarters(resolveFinancialCalendar('2027-01-10', 11), 1)[0]).toMatchObject({ from: '2026-08-01', to: '2026-10-31', label: 'Q4 FY26' })
  })

  it('withFinancialCalendar keeps the clock fields', () => {
    const c = withFinancialCalendar({ now: '2026-12-08T01:00:00.000Z', today: '2026-12-08', settledThrough: '2026-12-07' }, 7)
    expect(c.settledThrough).toBe('2026-12-07')
    expect(c.financial.quarter.label).toBe('Q2 FY27')
  })
})
