import { describe, it, expect } from 'vitest'
import { placementReadIsStale, placementStaleAfterHours, placementStaleReason, placementClocksWords } from '../../../shared/placement/precedence'

const NOW = '2026-11-25T10:00:00.000Z'
const daysAgo = (d: number) => new Date(Date.parse(NOW) - d * 86_400_000).toISOString()

describe('placement stale rule: the cadence plus 2 days', () => {
  it('is 33 days for monthly and 9 for weekly', () => {
    expect(placementStaleAfterHours('month')).toBe(33 * 24)
    expect(placementStaleAfterHours('week')).toBe(9 * 24)
  })
  it('falls back to 48 hours when no schedule is known', () => {
    expect(placementStaleAfterHours(null)).toBe(48)
    expect(placementStaleAfterHours(undefined)).toBe(48)
    expect(placementStaleAfterHours('fortnight')).toBe(48)
  })
  it('monthly: 25 days is current, 34 days is stale', () => {
    expect(placementReadIsStale(daysAgo(25), NOW, placementStaleAfterHours('month'))).toBe(false)
    expect(placementReadIsStale(daysAgo(34), NOW, placementStaleAfterHours('month'))).toBe(true)
  })
  it('weekly: 8 days is current, 10 days is stale', () => {
    expect(placementReadIsStale(daysAgo(8), NOW, placementStaleAfterHours('week'))).toBe(false)
    expect(placementReadIsStale(daysAgo(10), NOW, placementStaleAfterHours('week'))).toBe(true)
  })
  it('with no schedule a 3-day-old check is stale', () => {
    expect(placementReadIsStale(daysAgo(3), NOW)).toBe(true)
    expect(placementReadIsStale(null, NOW, 792)).toBe(true)
  })
})

describe('placementStaleReason: the cycle is old, or the worker has gone quiet', () => {
  const hoursAgo = (h: number) => new Date(Date.parse(NOW) - h * 3_600_000).toISOString()
  it('a recent cycle and a recent run is current', () => {
    expect(placementStaleReason({ startedAt: daysAgo(25), lastRunAt: hoursAgo(1), now: NOW, cadence: 'month' })).toBeNull()
  })
  it('trigger one: the cycle started more than the cadence plus 2 days ago', () => {
    expect(placementStaleReason({ startedAt: daysAgo(34), lastRunAt: hoursAgo(1), now: NOW, cadence: 'month' })).toBe('cycle-old')
  })
  it('trigger two: the last run is older than 48 hours even though the cycle is young', () => {
    expect(placementStaleReason({ startedAt: daysAgo(3), lastRunAt: hoursAgo(49), now: NOW, cadence: 'month' })).toBe('worker-quiet')
    expect(placementStaleReason({ startedAt: daysAgo(3), lastRunAt: hoursAgo(47), now: NOW, cadence: 'month' })).toBeNull()
    expect(placementStaleReason({ startedAt: daysAgo(3), lastRunAt: null, now: NOW, cadence: 'week' })).toBe('worker-quiet')
  })
  it('with no schedule the run is not judged, and no check at all is its own reason', () => {
    expect(placementStaleReason({ startedAt: hoursAgo(1), lastRunAt: null, now: NOW, cadence: null })).toBeNull()
    expect(placementStaleReason({ startedAt: null, lastRunAt: null, now: NOW, cadence: 'month' })).toBe('no-check')
  })
})

describe('placementClocksWords', () => {
  const ago = (iso: string) => `AGO(${iso.slice(11, 16)})`
  it('writes the two clocks as plain information', () => {
    expect(placementClocksWords({ startedAt: '2026-11-01T00:00:00.000Z', lastRunAt: '2026-11-25T09:20:00.000Z', cadence: 'month', now: NOW }, ago))
      .toBe('Full directory check started 1 Nov (monthly). Last run AGO(09:20).')
  })
  it('says so when neither has happened', () => {
    expect(placementClocksWords({ startedAt: null, lastRunAt: null, cadence: null, now: NOW }, ago))
      .toBe('No full directory check has run yet. The check has never run.')
  })
})
