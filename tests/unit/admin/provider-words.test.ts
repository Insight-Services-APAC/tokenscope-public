import { describe, it, expect } from 'vitest'
import { coverageBannerWords, providerName, reconciliationModeWords, runStatusWords } from '../../../shared/admin/provider-words'

const census = (over: Partial<{ available: boolean; stale: boolean; observedAt: string | null; reason: string | null }>) => ({
  census: { available: true, stale: false, observedAt: '2026-11-20T00:00:00.000Z', reason: null, ...over },
})

describe('provider words', () => {
  it('names providers and modes in words', () => {
    expect(providerName('github')).toBe('GitHub')
    expect(providerName('anthropic')).toBe('Anthropic')
    expect(reconciliationModeWords('reconciled')).toBe('Set to be checked against the bill')
    expect(reconciliationModeWords('indicative')).toBe('Usage shown, not checked against a bill')
    expect(reconciliationModeWords('reconciled')).not.toMatch(/^Checked/)
    expect(runStatusWords('success')).toBe('Succeeded')
    expect(runStatusWords('proposed')).toBe('Proposed')
  })
})

describe('coverageBannerWords', () => {
  it('says nothing when every census is fresh', () => {
    expect(coverageBannerWords([census({})])).toBeNull()
  })
  it('says not checked yet only when no census was ever obtained', () => {
    const w = coverageBannerWords([census({ available: false, observedAt: null })])
    expect(w?.title).toBe('GitHub coverage has not been checked yet')
  })
  it('says the check now fails when a census was lost after being obtained (the open coverage alert)', () => {
    const w = coverageBannerWords([census({ available: false, reason: 'forbidden' })])
    expect(w?.title).toBe('GitHub coverage can no longer be checked')
    expect(w?.title).not.toContain('not been checked yet')
  })
  it('says out of date for an expired census', () => {
    expect(coverageBannerWords([census({ stale: true })])?.title).toBe('GitHub coverage is out of date')
  })
})
