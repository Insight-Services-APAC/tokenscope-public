import { describe, it, expect } from 'vitest'
import {
  ANTHROPIC_REVISION_WINDOW_DAYS,
  GITHUB_USAGE_PULL_REACH_DAYS,
  pullCoversRecentWindow,
} from '../../../server/usage/source-observation'
import { analyticsPollWindow } from '../../../server/workers/registry'

const NOW = new Date('2026-11-18T05:30:00Z')

describe('pullCoversRecentWindow', () => {
  it("the Claude pollers' scheduled window qualifies", () => {
    expect(pullCoversRecentWindow(analyticsPollWindow(NOW), ANTHROPIC_REVISION_WINDOW_DAYS, NOW)).toBe(true)
  })

  it("the GitHub sync's yesterday-and-today qualifies", () => {
    expect(
      pullCoversRecentWindow({ startingAt: '2026-11-17', endingAt: '2026-11-18' }, GITHUB_USAGE_PULL_REACH_DAYS, NOW),
    ).toBe(true)
  })

  it('a backfill of January does not', () => {
    expect(
      pullCoversRecentWindow({ startingAt: '2026-01-01', endingAt: '2026-01-31' }, ANTHROPIC_REVISION_WINDOW_DAYS, NOW),
    ).toBe(false)
  })

  it('a re-pull of only the last two days does not (it confirmed nothing older)', () => {
    expect(
      pullCoversRecentWindow({ startingAt: '2026-11-16', endingAt: '2026-11-18' }, ANTHROPIC_REVISION_WINDOW_DAYS, NOW),
    ).toBe(false)
  })

  it('a window that stops two days short of today does not', () => {
    expect(
      pullCoversRecentWindow({ startingAt: '2026-10-01', endingAt: '2026-11-16' }, ANTHROPIC_REVISION_WINDOW_DAYS, NOW),
    ).toBe(false)
  })

  it('a wider window that reaches today does', () => {
    expect(
      pullCoversRecentWindow({ startingAt: '2026-09-01', endingAt: '2026-11-18' }, ANTHROPIC_REVISION_WINDOW_DAYS, NOW),
    ).toBe(true)
  })
})
