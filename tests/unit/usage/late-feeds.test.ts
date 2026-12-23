import { describe, it, expect } from 'vitest'
import { lateFeedsOf } from '../../../server/usage/spend/feeds'
import { lateFeedsSentence } from '../../../shared/usage/late-feeds'

const NOW = new Date('2026-10-28T09:00:00Z')
const pull = (provider: string, at: string) => ({ provider, pulled_at: at })

describe('lateFeedsOf', () => {
  it('counts whole days since the last complete pull, and nothing under a day', () => {
    expect(lateFeedsOf([pull('github', '2026-10-27T09:00:01Z')], NOW)).toEqual([])
    expect(lateFeedsOf([pull('github', '2026-10-27T09:00:00Z')], NOW)).toEqual([{ name: 'GitHub Copilot', days: 1, since: '2026-10-27' }])
    expect(lateFeedsOf([pull('github', '2026-10-25T10:00:00Z')], NOW)).toEqual([{ name: 'GitHub Copilot', days: 2, since: '2026-10-25' }])
  })

  it('puts the latest first, and leaves out a provider it cannot name, a future pull and an empty read', () => {
    expect(lateFeedsOf([pull('github', '2026-10-26T00:00:00Z'), pull('anthropic', '2026-10-24T00:00:00Z')], NOW).map((f) => f.name)).toEqual(['Claude', 'GitHub Copilot'])
    expect(lateFeedsOf([pull('nobody', '2026-10-01T00:00:00Z'), pull('github', '2026-10-29T00:00:00Z')], NOW)).toEqual([])
    expect(lateFeedsOf(null, NOW)).toEqual([])
  })
})

describe('lateFeedsSentence', () => {
  it('names the provider and the days, and says once that there is nothing to do', () => {
    expect(lateFeedsSentence([{ name: 'GitHub Copilot', days: 2, since: '2026-10-25' }])).toBe("GitHub Copilot's figures are 2 days late. There's nothing for you to do.")
    expect(lateFeedsSentence([{ name: 'Claude', part: true, days: 1, since: '2026-10-27' }, { name: 'GitHub Copilot', days: 3, since: '2026-10-25' }])).toBe(
      "Some of Claude's figures are 1 day late. GitHub Copilot's figures are 3 days late. There's nothing for you to do.",
    )
  })

  it('says nothing when none is late', () => {
    expect(lateFeedsSentence([])).toBeNull()
    expect(lateFeedsSentence(undefined)).toBeNull()
  })
})
