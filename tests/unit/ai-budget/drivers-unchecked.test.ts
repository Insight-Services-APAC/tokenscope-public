import { describe, expect, it } from 'vitest'
import { buildDrivers, type ToolRun } from '../../../server/ai-budget/forecast-loader'

const TODAY = '2026-11-20'
const DAYS = ['2026-11-01', '2026-11-02', '2026-11-03']

function microsoft(runout: unknown) {
  return { month: { runout, seats: null }, usdPerCredit: 0.01 } as never
}

function github(ageUnknownCount = 0) {
  return { unused: { seatsTotal: 10, unusedCount: 0, ageUnknownCount, unusedMonthlyCostUsd: 0 }, seats: null } as never
}

function run(tool: 'anthropic' | 'github', o: { perDay?: number; lastMetered?: number; complete?: boolean } = {}): ToolRun {
  const perDay = o.perDay ?? 10
  return {
    tool,
    label: tool,
    settledDays: DAYS,
    daily: new Map(perDay > 0 ? DAYS.map((d) => [d, perDay]) : []),
    monthBills: new Map([['2026-10', { meteredUsd: o.lastMetered ?? 310, seatUsd: 0, otherUsd: 0, complete: o.complete ?? true }]]),
  } as unknown as ToolRun
}

describe('buildDrivers: an empty list is "not checked" when a check could not run', () => {
  it('a context with no tool at all is unchecked', () => {
    expect(buildDrivers([], TODAY, null, null).unchecked).toBe(true)
  })

  it('Microsoft switched off does not hold back fully checked tools and known seats', () => {
    expect(buildDrivers([run('anthropic'), run('github')], TODAY, github(), null).unchecked).toBe(false)
  })

  it('seats whose last use is unknown leave the seat check unfinished', () => {
    expect(buildDrivers([run('anthropic')], TODAY, github(2), null).unchecked).toBe(true)
  })

  it('an incomplete bill for last month cannot be compared', () => {
    expect(buildDrivers([run('anthropic', { complete: false })], TODAY, github(), null).unchecked).toBe(true)
  })

  it('no spend this month against a real bill last month is unchecked (figures not in yet)', () => {
    expect(buildDrivers([run('anthropic', { perDay: 0 })], TODAY, github(), null).unchecked).toBe(true)
  })

  it('spend this month against a zero bill last month is unchecked (no base to compare)', () => {
    expect(buildDrivers([run('anthropic', { lastMetered: 0 })], TODAY, github(), null).unchecked).toBe(true)
  })

  it('no metered spend in either month is a real "no rise"', () => {
    expect(buildDrivers([run('github', { perDay: 0, lastMetered: 0 })], TODAY, github(), null).unchecked).toBe(false)
  })

  it('Microsoft data with no runout result is unchecked', () => {
    expect(buildDrivers([], TODAY, null, microsoft(null)).unchecked).toBe(true)
  })

  it.each(['too-few-days', 'no-prepaid-balance', 'no-funding'])('a runout missing its inputs (%s) is unchecked', (reason) => {
    expect(buildDrivers([], TODAY, null, microsoft({ kind: 'none', reason })).unchecked).toBe(true)
  })

  it('a runout that answered (no-burn) is checked', () => {
    expect(buildDrivers([], TODAY, null, microsoft({ kind: 'none', reason: 'no-burn' })).unchecked).toBe(false)
  })
})
