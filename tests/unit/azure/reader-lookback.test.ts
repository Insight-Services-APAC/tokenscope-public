import { describe, it, expect } from 'vitest'
import { resolveLookbackDays, isoDuration } from '../../../server/azure/reader'

const DURATIONS = { oneDay: 'P1D', sevenDays: 'P7D' }

describe('resolveLookbackDays', () => {
  it('defaults to 7 days when unset — the steady-state tick cost must not change', () => {
    expect(resolveLookbackDays(undefined)).toBe(7)
  })

  it('honours a widened recovery window up to the 90-day ceiling', () => {
    expect(resolveLookbackDays(30)).toBe(30)
    expect(resolveLookbackDays(90)).toBe(90)
    expect(resolveLookbackDays(1000)).toBe(90)
  })

  it('keeps the 1-day fast path', () => {
    expect(resolveLookbackDays(1)).toBe(1)
  })

  it('falls back to the default on nonsense rather than narrowing', () => {
    for (const bad of [0, -1, 0.5, Number.NaN, Number.NEGATIVE_INFINITY]) {
      expect(resolveLookbackDays(bad)).toBe(7)
    }
  })

  it('treats Infinity as "as wide as possible" — same as the liveBearerHours knob', () => {
    expect(resolveLookbackDays(Number.POSITIVE_INFINITY)).toBe(90)
  })

  it('floors a fractional request instead of emitting a fractional duration', () => {
    expect(resolveLookbackDays(7.9)).toBe(7)
    expect(resolveLookbackDays(30.5)).toBe(30)
  })
})

describe('isoDuration', () => {
  it('uses the SDK aliases for the two values that have them', () => {
    expect(isoDuration(1, DURATIONS)).toBe('P1D')
    expect(isoDuration(7, DURATIONS)).toBe('P7D')
  })

  it('emits valid ISO-8601 for values the SDK has no alias for', () => {
    expect(isoDuration(30, DURATIONS)).toBe('P30D')
    expect(isoDuration(90, DURATIONS)).toBe('P90D')
  })

  it('every value resolveLookbackDays can return produces a well-formed duration', () => {
    for (const raw of [undefined, 0, 1, 7, 7.9, 30, 90, 1000, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(isoDuration(resolveLookbackDays(raw), DURATIONS)).toMatch(/^P\d+D$/)
    }
  })
})

describe('LogAnalyticsReader.appliedLookbackDays', () => {
  it('reports the window the reader will actually use, not the raw option', async () => {
    const { LogAnalyticsReader } = await import('../../../server/azure/reader')
    expect(new LogAnalyticsReader('ws', {}).appliedLookbackDays).toBe(7)
    expect(new LogAnalyticsReader('ws', { lookbackDays: 90 }).appliedLookbackDays).toBe(90)
    expect(new LogAnalyticsReader('ws', { lookbackDays: 1000 }).appliedLookbackDays).toBe(90)
    expect(new LogAnalyticsReader('ws', { lookbackDays: 0 }).appliedLookbackDays).toBe(7)
  })
})
