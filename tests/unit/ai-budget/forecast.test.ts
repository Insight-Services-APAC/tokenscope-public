import { describe, it, expect } from 'vitest'
import {
  billReceivedFor,
  billedMonthsOf,
  companyForecast,
  daySettledForAll,
  forecastTool,
  pickDrivers,
  rateUpDriver,
  runoutDriver,
  unsettledDaysOf,
  unusedSeatsDriver,
  type MonthBill,
  type ToolForecastInput,
} from '../../../server/ai-budget/forecast'

const day = (n: number): string => `2026-11-${String(n).padStart(2, '0')}`
const range = (from: number, to: number): string[] => Array.from({ length: to - from + 1 }, (_, i) => day(from + i))
const bill = (metered: number, seat = 0, complete = true): MonthBill => ({ meteredUsd: metered, seatUsd: seat, otherUsd: 0, complete })

function input(over: Partial<ToolForecastInput> = {}): ToolForecastInput {
  return {
    tool: 'github',
    label: 'GitHub Copilot',
    estimated: false,
    year: 2026,
    today: '2026-11-20',
    settledDays: range(1, 17),
    dailyMeteredUsd: new Map(range(1, 17).map((d) => [d, 10])),
    monthBills: new Map([
      ['2026-08', bill(600)],
      ['2026-09', bill(900)],
      ['2026-10', bill(1200)],
    ]),
    seats: { count: 10, priceUsd: 15 },
    ...over,
  }
}

describe('forecastTool', () => {
  it('current month: 14-day mean times the days after the last settled day, seats once', () => {
    const f = forecastTool(input())
    const nov = f.months.find((m) => m.month === '2026-11')!
    expect(f.status).toBe('forecast')
    expect(f.daily_mean_usd).toBe(10)
    expect(f.settled_through).toBe('2026-11-17')
    expect(nov.metered_usd).toBe(300)
    expect(nov.fixed_usd).toBe(150)
    expect(nov.total_usd).toBe(450)
  })

  it('counts a seat once: a seat already billed this month is not added again', () => {
    const f = forecastTool(input({ monthBills: new Map([...input().monthBills, ['2026-11', bill(170, 150)]]) }))
    const nov = f.months.find((m) => m.month === '2026-11')!
    expect(nov.fixed_usd).toBe(150)
    expect(nov.total_usd).toBe(450)
    const dec = f.months.find((m) => m.month === '2026-12')!
    expect(dec.fixed_usd).toBe(150)
  })

  it('later month: mean of the last 3 complete months, fixed seats once per month; year adds up', () => {
    const f = forecastTool(input())
    const dec = f.months.find((m) => m.month === '2026-12')!
    expect(dec.metered_usd).toBe(900)
    expect(dec.total_usd).toBe(1050)
    expect(f.basis_later).toContain('last 3 complete months')
    expect(f.year_usd).toBe(2700 + 450 + 1050)
  })

  it('a day with no bill to wait for is neither a gap nor forecast, also after the last settled day', () => {
    const values = new Map(range(5, 17).concat(['2026-10-31']).map((d) => [d, 10]))
    const days = [...range(5, 17)]
    const f = forecastTool(input({ seats: null, windowAcrossYear: true, settledDays: ['2026-10-31', ...days], noBillDays: [...range(1, 4), day(18), day(19)], dailyMeteredUsd: values }))
    expect(f.daily_mean_usd).toBe(10)
    expect(f.months.find((m) => m.month === '2026-11')!.metered_usd).toBe(130 + 10 * (30 - 13 - 6))
    expect(f.incomplete).toEqual([])
  })

  it('the later-month mean counts a month over the days it had a bill for', () => {
    const noBillDays = range(1, 20).map((d) => d.replace('2026-11', '2026-10'))
    const f = forecastTool(input({ seats: null, noBillDays, monthBills: new Map([['2026-10', bill(1100)]]) }))
    expect(f.months.find((m) => m.month === '2026-12')!.metered_usd).toBe(3100)
  })

  it('a bill that is not read any more is what was billed so far, however few days are left in the window', () => {
    for (const settledDays of [range(1, 17), range(1, 3), []]) {
      const f = forecastTool(input({ seats: null, ended: true, settledDays, monthBills: new Map([['2026-10', bill(300, 0, false)], ['2026-11', bill(170)]]) }))
      expect(f).toMatchObject({ status: 'forecast', year_usd: 470, daily_mean_usd: 0, incomplete: [] })
      expect(f.months.slice(10).map((m) => m.total_usd)).toEqual([170, 0])
      expect(companyForecast([f]).year_usd).toBe(470)
    }
  })

  it('a day no pull covered is neither counted as spend nor skipped: it is forecast at the mean and surfaced', () => {
    const settled = range(1, 17).filter((d) => d !== day(10))
    const values = new Map<string, number>()
    for (const d of range(1, 17)) values.set(d, Number(d.slice(8)) >= 11 ? 20 : 10)
    const f = forecastTool(input({ settledDays: settled, dailyMeteredUsd: values }))
    expect(f.daily_mean_usd).toBe(15)
    const nov = f.months.find((m) => m.month === '2026-11')!
    expect(nov.metered_usd).toBe(230 + 15 * 14)
    expect(f.incomplete.join(' ')).toContain('1 day of 2026-11 up to 2026-11-17 is not covered')
  })

  it('a bill the pulls did not finish is left out of the later-month basis and named', () => {
    const f = forecastTool(input({ monthBills: new Map([['2026-08', bill(600)], ['2026-09', bill(900)], ['2026-10', bill(50, 0, false)]]) }))
    expect(f.months.find((m) => m.month === '2026-12')!.metered_usd).toBe(750)
    expect(f.basis_later).toContain('2 complete months that exist (2026-08, 2026-09)')
    expect(f.incomplete).toEqual(['2026-10: the bill is incomplete, so the month is left out of the later-month basis'])
  })

  it('fewer than 3 complete months: uses the ones that exist and says so', () => {
    const f = forecastTool(input({ monthBills: new Map([['2026-09', bill(900)], ['2026-10', bill(1200)]]) }))
    const dec = f.months.find((m) => m.month === '2026-12')!
    expect(dec.metered_usd).toBe(1050)
    expect(f.basis_later).toContain('2 complete months that exist')
  })

  it('no complete month: falls back to the 14-day mean times the days in the month', () => {
    const f = forecastTool(input({ monthBills: new Map() }))
    expect(f.months.find((m) => m.month === '2026-12')!.metered_usd).toBe(310)
  })

  it('a year that has not started gets no forecast, however much history there is', () => {
    const f = forecastTool(input({ year: 2027 }))
    expect(f.status).toBe('none')
    expect(f.reason).toBe('year-not-started')
    expect(f.basis_current).toBe('The year has not started: no forecast.')
    expect(f.year_usd).toBeNull()
  })

  it('fewer than 14 settled days: no forecast, closed months stay as billed', () => {
    const f = forecastTool(input({ settledDays: range(5, 17) }))
    expect(f.status).toBe('none')
    expect(f.reason).toBe('fewer-than-14-settled-days')
    expect(f.year_usd).toBeNull()
    expect(f.months.find((m) => m.month === '2026-10')!.total_usd).toBe(1200)
    expect(f.months.find((m) => m.month === '2026-12')!.total_usd).toBe(0)
  })

  it('does not treat the last 3 days as settled', () => {
    const f = forecastTool(input({ settledDays: range(1, 20) }))
    expect(f.settled_through).toBe('2026-11-17')
    expect(f.settled_day_count).toBe(17)
  })

  it('flags a missing seat price instead of inventing one', () => {
    const f = forecastTool(input({ seats: { count: 10, priceUsd: null } }))
    expect(f.incomplete).toEqual(['no seat price on the rate plan'])
    expect(f.months.find((m) => m.month === '2026-12')!.fixed_usd).toBe(0)
  })
})

describe('a tool with no bill for the year is a missing input, not $0 (issue 849)', () => {
  const none = new Map<string, MonthBill>()
  const one = new Map<string, MonthBill>([['2026-10', bill(100)]])
  const args = (over: Partial<Parameters<typeof billReceivedFor>[0]> = {}) => ({ estimated: false, year: 2026, today: '2026-11-25', monthBills: none, ...over })

  it('no bill row in the year so far: not received; one closed month with a bill: received', () => {
    expect(billReceivedFor(args())).toBe(false)
    expect(billReceivedFor(args({ monthBills: one }))).toBe(true)
  })

  it('a bill from another year does not count', () => {
    expect(billReceivedFor(args({ monthBills: new Map([['2025-12', bill(100)]]) }))).toBe(false)
  })

  it('January with no bill is "no bill yet" too, never $0 (issue 849); a past year is judged on all its months; a future year and an estimated tool are never held to it', () => {
    expect(billReceivedFor(args({ today: '2026-01-20' }))).toBe(false)
    expect(billReceivedFor(args({ today: '2026-01-20', monthBills: new Map([['2025-12', bill(1)]]) }))).toBe(false)
    expect(billReceivedFor(args({ today: '2027-01-20' }))).toBe(false)
    expect(billReceivedFor(args({ year: 2027 }))).toBe(true)
    expect(billReceivedFor(args({ estimated: true }))).toBe(true)
  })

  it('a January forecast never leans on the previous year\'s days', () => {
    const dec = Array.from({ length: 12 }, (_, i) => `2025-12-${String(20 + i).padStart(2, '0')}`)
    const jan = ['2026-01-01', '2026-01-02', '2026-01-03']
    const f = forecastTool(input({ today: '2026-01-10', settledDays: [...dec, ...jan], billReceived: true, dailyMeteredUsd: new Map([...dec, ...jan].map((d) => [d, 10])) }))
    expect(f.status).toBe('none')
    expect(f.settled_day_count).toBe(3)
  })

  it('forecastTool: no forecast, no year figure, and the missing bill is named', () => {
    const f = forecastTool(input({ monthBills: none, billReceived: false }))
    expect(f.status).toBe('none')
    expect(f.reason).toBe('no-bill')
    expect(f.year_usd).toBeNull()
    expect(f.incomplete).toContain('GitHub Copilot: no bill received for 2026')
    expect(forecastTool(input({ billReceived: true })).status).toBe('forecast')
  })

  it('the company forecast leaves it out and says why', () => {
    const f = companyForecast([forecastTool(input({ monthBills: none, billReceived: false })), forecastTool(input({ tool: 'anthropic', label: 'Claude' }))])
    expect(f.included).toEqual(['anthropic'])
    expect(f.excluded).toEqual([{ tool: 'github', label: 'GitHub Copilot', reason: 'GitHub Copilot: no bill received yet.' }])
  })
})

describe('unsettledDaysOf: only open-month days, never a billed month (issue 849)', () => {
  const today = '2026-11-25'
  const from = '2026-08-25'
  const bills = new Map<string, MonthBill>([['2026-08', bill(1)], ['2026-09', bill(1)], ['2026-10', bill(1)]])
  const settledNov = Array.from({ length: 21 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`)

  it('counts the 3 recent days of the current month, not the 64 days of the billed months before coverage began', () => {
    const days = unsettledDaysOf(settledNov, today, from, billedMonthsOf(bills, today))
    expect(days).toEqual(['2026-11-22', '2026-11-23', '2026-11-24'])
  })

  it('a closed month whose bill has not arrived is still open, so its uncovered days count', () => {
    const open = billedMonthsOf(new Map([['2026-08', bill(1)], ['2026-09', bill(1)]]), today)
    const days = unsettledDaysOf(settledNov, today, from, open)
    expect(days[0]).toBe('2026-10-01')
    expect(days).toHaveLength(31 + 3)
  })

  it('the current month is never billed, even when a seat line is already in', () => {
    expect([...billedMonthsOf(new Map([['2026-11', bill(5, 5)], ['2026-10', bill(1)]]), today)]).toEqual(['2026-10'])
  })
})

describe('unusedSeatsDriver: an unknown price keeps the driver and invents no dollars (issue 849)', () => {
  it('lists the count with the price not set, and no effect in dollars', () => {
    const d = unusedSeatsDriver({ tool: 'github', count: 31, monthlyUsd: null, windowDays: 30, name: 'GitHub Copilot' })!
    expect(d.title).toBe('31 unused GitHub Copilot seats; seat price not set')
    expect(d.figure).toBe('31 seats')
    expect(d.effect_usd).toBe(0)
    expect(d.title).not.toContain('$')
  })

  it('an estimated count (names hidden) says so in the title and the figure', () => {
    const d = unusedSeatsDriver({ tool: 'microsoft', count: 12, monthlyUsd: null, windowDays: 28, name: 'Microsoft 365 Copilot', estimate: true })!
    expect(d.title).toBe('about 12 unused Microsoft 365 Copilot seats; seat price not set')
    expect(d.figure).toBe('~12 seats')
    const p = unusedSeatsDriver({ tool: 'microsoft', count: 12, monthlyUsd: 120, windowDays: 28, name: 'Microsoft 365 Copilot', estimate: true })!
    expect(p.title).toContain('about 12 unused')
    expect(p.title).toBe('about 12 unused Microsoft 365 Copilot seats cost about $120 a month')
    expect(p.figure).toBe('~$120')
    const exact = unusedSeatsDriver({ tool: 'github', count: 12, monthlyUsd: 120, windowDays: 30, name: 'GitHub Copilot' })!
    expect(exact.title).toBe('12 unused GitHub Copilot seats cost $120 a month')
    expect(exact.figure).toBe('$120')
  })

  it('no seats unused, or a known price of $0, is no driver', () => {
    expect(unusedSeatsDriver({ tool: 'github', count: 0, monthlyUsd: null, windowDays: 30, name: 'GitHub Copilot' })).toBeNull()
    expect(unusedSeatsDriver({ tool: 'github', count: 4, monthlyUsd: 0, windowDays: 30, name: 'GitHub Copilot' })).toBeNull()
  })

  it('a priced driver ranks above an unpriced one', () => {
    const priced = unusedSeatsDriver({ tool: 'microsoft', count: 2, monthlyUsd: 10, windowDays: 28, name: 'Microsoft 365 Copilot' })
    const unpriced = unusedSeatsDriver({ tool: 'github', count: 31, monthlyUsd: null, windowDays: 30, name: 'GitHub Copilot' })
    expect(pickDrivers([unpriced, priced]).map((d) => d.tool)).toEqual(['microsoft', 'github'])
  })
})

describe('daySettledForAll: one notion of a settled day', () => {
  const tool = (days: string[], windowFrom = '2026-10-01') => ({ settledDays: new Set(days), windowFrom })

  it('needs age and every tool covering the day', () => {
    const covered = tool(['2026-11-10'])
    expect(daySettledForAll('2026-11-10', '2026-11-20', [covered])).toBe(true)
    expect(daySettledForAll('2026-11-10', '2026-11-20', [covered, tool([])])).toBe(false)
    expect(daySettledForAll('2026-11-18', '2026-11-20', [tool(['2026-11-18'])])).toBe(false)
  })

  it('a day before the per-day window is settled by age alone', () => {
    expect(daySettledForAll('2026-08-10', '2026-11-20', [tool([])])).toBe(true)
  })
})

describe('companyForecast', () => {
  it('leaves out a tool with too little history and names it', () => {
    const a = forecastTool(input({ tool: 'anthropic', label: 'Claude', seats: null }))
    const b = forecastTool(input({ settledDays: range(10, 17) }))
    const c = companyForecast([a, b])
    expect(c.included).toEqual(['anthropic'])
    expect(c.excluded.map((e) => e.tool)).toEqual(['github'])
    expect(c.excluded[0]!.reason).toContain('8 settled')
    expect(c.year_usd).toBe(a.year_usd)
  })

  it('has no year figure when no tool can forecast', () => {
    const c = companyForecast([forecastTool(input({ settledDays: [] }))])
    expect(c.year_usd).toBeNull()
    expect(c.excluded).toHaveLength(1)
  })
})

describe('drivers', () => {
  it('rate-up needs more than 20% and a positive last month', () => {
    expect(rateUpDriver({ tool: 'anthropic', name: 'Claude', thisMonthMean: 120, lastMonthMean: 100, remainingDays: 10 })).toBeNull()
    expect(rateUpDriver({ tool: 'anthropic', name: 'Claude', thisMonthMean: 5, lastMonthMean: 0, remainingDays: 10 })).toBeNull()
    const d = rateUpDriver({ tool: 'anthropic', name: 'Claude', thisMonthMean: 138, lastMonthMean: 100, remainingDays: 10 })!
    expect(d.figure).toBe('+38%')
    expect(d.effect_usd).toBe(380)
    const big = rateUpDriver({ tool: 'anthropic', name: 'Claude', thisMonthMean: 5608.72, lastMonthMean: 3358.43, remainingDays: 10 })!
    expect(big.detail).toBe('An average settled day costs $5,609 this month, against $3,358 last month.')
    expect(big.detail).not.toMatch(/mean/i)
  })

  it('a pool that lasts past the month end is not a driver', () => {
    expect(runoutDriver({ daysLeftInPool: 12, daysLeftInMonth: 10, dailyBurnCredits: 1000, usdPerCredit: 0.01, runOutDay: '2026-12-02' })).toBeNull()
    const d = runoutDriver({ daysLeftInPool: 4, daysLeftInMonth: 10, dailyBurnCredits: 1000, usdPerCredit: 0.01, runOutDay: '2026-11-24' })!
    expect(d.effect_usd).toBe(60)
  })

  it('keeps three, largest dollar effect first', () => {
    const picked = pickDrivers([
      unusedSeatsDriver({ tool: 'github', count: 38, monthlyUsd: 570, windowDays: 30, name: 'GitHub Copilot' }),
      rateUpDriver({ tool: 'anthropic', name: 'Claude', thisMonthMean: 200, lastMonthMean: 100, remainingDays: 10 }),
      runoutDriver({ daysLeftInPool: 4, daysLeftInMonth: 10, dailyBurnCredits: 1000, usdPerCredit: 0.01, runOutDay: '2026-11-24' }),
      unusedSeatsDriver({ tool: 'microsoft', count: 2, monthlyUsd: 10, windowDays: 28, name: 'Microsoft 365 Copilot' }),
      null,
    ])
    expect(picked.map((d) => d.effect_usd)).toEqual([1000, 570, 60])
  })
})
