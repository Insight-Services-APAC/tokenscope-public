// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { exhaustionDate, quotaProjection, runRate } from '../../../server/usage/projections'

describe('runRate (linear-mtd, AEUF billing.py:486 port)', () => {
  it('scales MTD by days_in_month / days_elapsed', () => {
    const r = runRate(100, new Date('2026-06-15T12:00:00Z'))
    expect(r.projected_month_end_usd).toBe('200.00')
    expect(r.days_elapsed).toBe(15)
    expect(r.days_in_month).toBe(30)
    expect(r.method).toBe('linear-mtd')
    expect(r.is_projection).toBe(true)
  })

  it('day 1 of the month does not divide by zero or explode', () => {
    const r = runRate(10, new Date('2026-06-01T03:00:00Z'))
    expect(r.days_elapsed).toBe(1)
    expect(r.projected_month_end_usd).toBe('300.00')
    expect(r.is_projection).toBe(true)
  })

  it('handles 31-day and 28-day months', () => {
    expect(runRate(31, new Date('2026-07-31T00:00:00Z')).projected_month_end_usd).toBe('31.00')
    expect(runRate(14, new Date('2027-02-14T00:00:00Z')).days_in_month).toBe(28)
  })

  it('is NOT a projection on the last day of the month — the scale factor is 1', () => {
    const lastDay = runRate(1449.7, new Date('2026-07-31T06:27:00Z'))
    expect(lastDay.days_elapsed).toBe(31)
    expect(lastDay.days_in_month).toBe(31)
    expect(lastDay.projected_month_end_usd).toBe('1449.70')
    expect(lastDay.is_projection).toBe(false)
    expect(runRate(500, new Date('2026-06-30T23:00:00Z')).is_projection).toBe(false)
    expect(runRate(500, new Date('2026-06-29T23:00:00Z')).is_projection).toBe(true)
  })
})

describe('quotaProjection (the STATE, not a date that has to be read for what it is not)', () => {
  const midJune = new Date('2026-06-15T12:00:00Z')

  it('projects a within-month exhaustion date at the MTD daily rate', () => {
    expect(quotaProjection(150, 200, midJune)).toEqual({ state: 'projected', date: '2026-06-20' })
  })

  it('says EXHAUSTED, with the overage, when the quota is already passed', () => {
    expect(quotaProjection(6846.35, 3100, midJune)).toEqual({
      state: 'exhausted',
      over_usd: '3746.35',
    })
    expect(quotaProjection(300, 300, midJune)).toEqual({ state: 'exhausted', over_usd: '0.00' })
  })

  it('distinguishes no-quota from no-spend rather than collapsing both to null', () => {
    expect(quotaProjection(100, 0, midJune)).toEqual({ state: 'no-quota' })
    expect(quotaProjection(0, 300, midJune)).toEqual({ state: 'no-spend' })
  })

  it('exhaustion that lands in a FUTURE month → not-at-this-pace (MTD resets at month-end)', () => {
    expect(quotaProjection(150, 310, midJune)).toEqual({ state: 'not-at-this-pace' })
    expect(quotaProjection(15, 300, midJune)).toEqual({ state: 'not-at-this-pace' })
    expect(quotaProjection(150, 300, midJune)).toEqual({ state: 'projected', date: '2026-06-30' })
  })
})

describe('quotaProjection — the day the quota runs out ON (day semantics)', () => {
  const midJune = new Date('2026-06-15T12:00:00Z')

  it('names the day the exhausting increment lands on, not the day after it', () => {
    const jan5 = new Date('2026-01-05T09:00:00Z')
    expect(quotaProjection(50, 100, jan5)).toEqual({ state: 'projected', date: '2026-01-10' })
    expect(exhaustionDate(50, 100, jan5)).toBe('2026-01-10')
  })

  it('rolls a part-day overshoot to the day spend actually crosses the quota', () => {
    expect(quotaProjection(150, 205, midJune)).toEqual({ state: 'projected', date: '2026-06-21' })
  })

  it('never back-dates the runout onto a day that has already elapsed', () => {
    const p = quotaProjection(299.99, 300, midJune)
    expect(p).toEqual({ state: 'projected', date: '2026-06-16' })
    expect(p.state === 'projected' && p.date > '2026-06-15').toBe(true)
  })

  it('holds for operand pairs whose quotient is NOT exactly representable', () => {
    const jun1 = new Date('2026-06-01T09:00:00Z')
    expect(quotaProjection(33.41, 100.23, jun1)).toEqual({ state: 'projected', date: '2026-06-03' })
    expect(quotaProjection(10.02, 300.6, jun1)).toEqual({ state: 'projected', date: '2026-06-30' })
    expect(exhaustionDate(10.02, 300.6, jun1)).toBe('2026-06-30')
  })

  it('rounds down only inside money precision, never over a real cent', () => {
    const jun1 = new Date('2026-06-01T09:00:00Z')
    expect(quotaProjection(10, 100.01, jun1)).toEqual({ state: 'projected', date: '2026-06-11' })
    expect(quotaProjection(10, 100, jun1)).toEqual({ state: 'projected', date: '2026-06-10' })
  })
})

describe('exhaustionDate — the date-shaped view of the same arithmetic', () => {
  const midJune = new Date('2026-06-15T12:00:00Z')

  it('projects a within-month exhaustion date at the MTD daily rate', () => {
    expect(exhaustionDate(150, 200, midJune)).toBe('2026-06-20')
  })

  it('already exhausted → today (the lossy encoding the state type exists to replace)', () => {
    expect(exhaustionDate(350, 300, midJune)).toBe('2026-06-15')
  })

  it('no allocation or no spend → null', () => {
    expect(exhaustionDate(100, 0, midJune)).toBeNull()
    expect(exhaustionDate(0, 300, midJune)).toBeNull()
  })

  it('exhaustion that lands in a FUTURE month → null (MTD resets at month-end; no cross-month projection)', () => {
    expect(exhaustionDate(150, 310, midJune)).toBeNull()
    expect(exhaustionDate(15, 300, midJune)).toBeNull()
    expect(exhaustionDate(150, 300, midJune)).toBe('2026-06-30')
  })

  it('agrees with quotaProjection on every state — one implementation, two views', () => {
    const cases: [number, number][] = [
      [150, 200],
      [350, 300],
      [100, 0],
      [0, 300],
      [150, 300],
      [150, 310],
      [150, 205],
      [299.99, 300],
      [15, 300],
    ]
    for (const [mtd, quota] of cases) {
      const p = quotaProjection(mtd, quota, midJune)
      const d = exhaustionDate(mtd, quota, midJune)
      if (p.state === 'projected') expect(d).toBe(p.date)
      else if (p.state === 'exhausted') expect(d).toBe('2026-06-15')
      else expect(d).toBeNull()
    }
  })
})
