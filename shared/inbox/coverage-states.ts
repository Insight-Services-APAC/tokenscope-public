export const COVERAGE_STATE_WORDS: Readonly<Record<string, string>> = {
  mislinked: 'linked to a different enterprise in TokenScope',
  'coverage-unknown': "not classifiable: TokenScope lost permission to read it, or another app is installed",
  stale: 'no longer a member of this enterprise on GitHub, but still set up in TokenScope',
  'not-installed': 'a member of this enterprise without the TokenScope reconciliation app installed',
  suspended: 'installed, but its app installation is suspended',
  'not-onboarded': 'installed, but has no Business Unit to bill to',
  connected: 'connected',
}

export function coverageStateWords(state: string | null | undefined): string {
  return (state && COVERAGE_STATE_WORDS[state]) || 'not fully connected'
}

export function coverageOrgGapSubject(org: string, enterpriseExternalId: string, state: string | null | undefined): string {
  return `GitHub org '${org}' (${enterpriseExternalId}) is ${coverageStateWords(state)}`
}
