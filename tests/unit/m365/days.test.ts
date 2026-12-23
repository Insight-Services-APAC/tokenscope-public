import { describe, it, expect } from 'vitest'
import {
  addDays,
  answeredState,
  daysToPull,
  expiredMissingDays,
  isSettled,
  missingState,
  rowsHash,
  M365_FIRST_PULL_DAYS,
  M365_MAX_DAYS_PER_RUN,
  type HeldDay,
} from '../../../server/m365/days'

const NOW = Date.parse('2026-11-20T10:00:00Z')
const TODAY = '2026-11-20'

describe('settled (D1): two UTC days after the day ends', () => {
  it('a day is settled once day + 3 <= today', () => {
    expect(isSettled('2026-11-17', TODAY)).toBe(true)
    expect(isSettled('2026-11-18', TODAY)).toBe(false)
    expect(isSettled('2026-11-19', TODAY)).toBe(false)
  })
})

describe('answeredState: complete needs settled AND two agreeing pulls', () => {
  it('first pull of a settled day is provisional', () => {
    expect(answeredState('2026-11-10', TODAY, 'h1', null)).toEqual({ state: 'provisional', agreeCount: 1 })
  })
  it('a second agreeing pull of a settled day is complete', () => {
    expect(answeredState('2026-11-10', TODAY, 'h1', { pullHash: 'h1', agreeCount: 1 })).toEqual({ state: 'complete', agreeCount: 2 })
  })
  it('agreeing pulls of an unsettled day stay provisional', () => {
    expect(answeredState('2026-11-19', TODAY, 'h1', { pullHash: 'h1', agreeCount: 5 }).state).toBe('provisional')
  })
  it('a changed answer starts the count again', () => {
    expect(answeredState('2026-11-10', TODAY, 'h2', { pullHash: 'h1', agreeCount: 3 })).toEqual({ state: 'provisional', agreeCount: 1 })
  })
})

describe('missingState (D3): missing is never zero, retried for 14 days', () => {
  it('a first miss is missing, stamped now', () => {
    expect(missingState(undefined, NOW)).toEqual({ state: 'missing', firstMissingAt: new Date(NOW).toISOString() })
  })
  it('still missing 14 days after the first miss: unavailable', () => {
    const first = new Date(NOW - 14 * 86_400_000).toISOString()
    expect(missingState({ day: '2026-11-01', state: 'missing', firstMissingAt: first }, NOW)).toEqual({ state: 'unavailable', firstMissingAt: first })
  })
  it('a day already answered keeps its figures', () => {
    expect(missingState({ day: '2026-11-18', state: 'provisional', firstMissingAt: null }, NOW)).toBeNull()
    expect(missingState({ day: '2026-11-10', state: 'complete', firstMissingAt: null }, NOW)).toBeNull()
  })
})

describe('expiredMissingDays: an old missing day finishes as unavailable without a request', () => {
  it('names the missing days past their 14 days, and only those', () => {
    const old = new Date(NOW - 15 * 86_400_000).toISOString()
    const recent = new Date(NOW - 2 * 86_400_000).toISOString()
    const held: HeldDay[] = [
      { day: '2026-10-01', state: 'missing', firstMissingAt: old },
      { day: '2026-11-16', state: 'missing', firstMissingAt: recent },
      { day: '2026-10-02', state: 'provisional', firstMissingAt: null },
      { day: '2026-09-30', state: 'unavailable', firstMissingAt: old },
    ]
    expect(expiredMissingDays(held, NOW)).toEqual(['2026-10-01'])
    expect(daysToPull(TODAY, held, NOW)).not.toContain('2026-10-01')
  })
})

describe('rowsHash', () => {
  it('ignores order, sees a changed figure', () => {
    const a = [
      { serviceId: 'cowork', consumedQuantity: 10 },
      { serviceId: 'chat', consumedQuantity: 5 },
    ]
    expect(rowsHash(a)).toBe(rowsHash([...a].reverse()))
    expect(rowsHash(a)).not.toBe(rowsHash([{ serviceId: 'cowork', consumedQuantity: 11 }, a[1]!]))
  })
})

describe('daysToPull', () => {
  it('first run: the last 30 completed days, newest first, never today', () => {
    const days = daysToPull(TODAY, [], NOW)
    expect(days[0]).toBe('2026-11-19')
    expect(days).toHaveLength(M365_FIRST_PULL_DAYS)
    expect(days).not.toContain(TODAY)
  })

  it('a day of the first window whose read failed is asked again after newer days arrived, also when older than 7 days', () => {
    const held: HeldDay[] = Array.from({ length: M365_FIRST_PULL_DAYS }, (_, i) => addDays(TODAY, -(i + 1)))
      .filter((day) => day !== '2026-11-04')
      .map((day) => ({ day, state: 'complete', firstMissingAt: null }))
    const days = daysToPull(TODAY, held, NOW)
    expect(days).toContain('2026-11-04')
    expect(days).toHaveLength(8)
  })

  it('later runs: new days, the trailing 7, provisional and retryable missing days; complete old days are left', () => {
    const held: HeldDay[] = [
      { day: '2026-11-17', state: 'provisional', firstMissingAt: null },
      { day: '2026-11-01', state: 'complete', firstMissingAt: null },
      { day: '2026-11-02', state: 'provisional', firstMissingAt: null },
      { day: '2026-11-03', state: 'missing', firstMissingAt: new Date(NOW - 3 * 86_400_000).toISOString() },
      { day: '2026-10-20', state: 'missing', firstMissingAt: new Date(NOW - 20 * 86_400_000).toISOString() },
      { day: '2026-10-21', state: 'unavailable', firstMissingAt: new Date(NOW - 30 * 86_400_000).toISOString() },
    ]
    const days = daysToPull(TODAY, held, NOW)
    for (let i = 1; i <= 7; i++) expect(days).toContain(addDays(TODAY, -i))
    expect(days).toContain('2026-11-02')
    expect(days).toContain('2026-11-03')
    expect(days).not.toContain('2026-11-01')
    expect(days).not.toContain('2026-10-20')
    expect(days).not.toContain('2026-10-21')
  })

  it('a backfill adds up to 92 days not yet held, and the run is capped', () => {
    const held: HeldDay[] = [{ day: '2026-11-19', state: 'provisional', firstMissingAt: null }]
    const days = daysToPull(TODAY, held, NOW, { from: '2025-11-01', to: '2026-10-31' })
    expect(days).toContain('2026-10-31')
    expect(days.length).toBeLessThanOrEqual(M365_MAX_DAYS_PER_RUN)
    expect(days.filter((d) => d <= '2026-10-31')).toHaveLength(92)
  })
})
