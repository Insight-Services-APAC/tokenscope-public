import { describe, it, expect } from 'vitest'
import { analyticsPollWindow, ANTHROPIC_REVISION_WINDOW_DAYS } from '../../../server/workers/registry'

describe('analyticsPollWindow', () => {
  it('ends at today (UTC date)', () => {
    const { endingAt } = analyticsPollWindow(new Date('2026-06-24T09:00:00Z'))
    expect(endingAt).toBe('2026-06-24')
  })

  it('starts exactly 30 days before today', () => {
    const { startingAt } = analyticsPollWindow(new Date('2026-06-24T09:00:00Z'))
    expect(startingAt).toBe('2026-05-25')
    expect(ANTHROPIC_REVISION_WINDOW_DAYS).toBe(30)
  })

  it('REGRESSION: crosses the month boundary so late prior-month revisions are re-pulled', () => {
    const { startingAt, endingAt } = analyticsPollWindow(new Date('2026-06-02T00:30:00Z'))
    expect(endingAt).toBe('2026-06-02')
    expect(startingAt).toBe('2026-05-03')
    expect(startingAt <= '2026-05-28').toBe(true)
  })

  it('crosses a year boundary', () => {
    const { startingAt, endingAt } = analyticsPollWindow(new Date('2026-01-05T12:00:00Z'))
    expect(endingAt).toBe('2026-01-05')
    expect(startingAt).toBe('2025-12-06')
  })

  it('uses UTC, not local time, for the day boundary', () => {
    const { endingAt } = analyticsPollWindow(new Date('2026-06-24T23:59:59Z'))
    expect(endingAt).toBe('2026-06-24')
  })
})
