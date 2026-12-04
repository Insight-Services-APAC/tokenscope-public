export function providerName(provider: string): string {
  if (provider === 'github') return 'GitHub'
  if (provider === 'anthropic') return 'Anthropic'
  return provider
}

const MODE_WORDS: Readonly<Record<string, string>> = Object.freeze({
  reconciled: 'Set to be checked against the bill',
  indicative: 'Usage shown, not checked against a bill',
})

export function reconciliationModeWords(mode: string): string {
  return Object.hasOwn(MODE_WORDS, mode) ? MODE_WORDS[mode]! : mode
}

export function runStatusWords(status: string): string {
  if (status === 'success') return 'Succeeded'
  if (status === 'failure') return 'Failed'
  if (status === 'running') return 'Running'
  if (status === 'proposed') return 'Proposed'
  if (status === 'applied') return 'Applied'
  if (status === 'rejected') return 'Rejected'
  if (status === 'superseded') return 'Superseded'
  return status
}

export interface CoverageObservation {
  census: { available: boolean; stale: boolean; observedAt: string | null; reason: string | null }
}

export interface CoverageBannerWords {
  title: string
  detail: string
}

export function coverageBannerWords(list: readonly CoverageObservation[]): CoverageBannerWords | null {
  const unknown = list.filter((c) => !c.census.available || c.census.stale)
  if (unknown.length === 0) return null
  const lost = unknown.filter((c) => !c.census.available && c.census.observedAt != null)
  const never = unknown.filter((c) => !c.census.available && c.census.observedAt == null)
  const stale = unknown.filter((c) => c.census.available && c.census.stale)
  const detail = 'Until it is checked, TokenScope cannot say whether every Copilot organisation is counted.'
  if (lost.length > 0) {
    return { title: 'GitHub coverage can no longer be checked', detail: `${detail} It was checked before and the check now fails: see the coverage alert above, then recheck.` }
  }
  if (never.length === unknown.length && stale.length === 0) return { title: 'GitHub coverage has not been checked yet', detail }
  return { title: 'GitHub coverage is out of date', detail }
}
